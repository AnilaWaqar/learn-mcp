// Publishing events (step 15): from the outbox, through a queue, to webhook
// subscribers.
//
// How one event flows:
//   1. createOrder writes it to event_outbox in the order's own transaction
//      (src/event-outbox.ts). Nothing is sent yet.
//   2. After the commit, the tool (or the import consumer) calls
//      announceEvents: one small message, "this company has new events", on
//      the events queue. It returns at once, so a slow subscriber never holds
//      up create_order. If even that send fails, the event is still in the
//      outbox, and the hourly sweep (sweepOutbox) announces it again.
//   3. The queue consumer (consumeEventsMessage) claims the company's
//      undelivered events, re-reads who is a member NOW, finds each member's
//      webhook subscriptions in their UserState, posts each matching event
//      (signed), and marks the events published.
//
// Poll needs none of this: events/poll and list_recent_events read the
// outbox directly. Delivery here is for webhooks only.
import * as z from "zod";
import { safeErrorFields } from "./errors";
import { span } from "./observability";
import { claimUndelivered, hasStaleUndelivered, markPublished, releaseClaims, type StoredEvent } from "./event-outbox";
import { matchesArguments, type EventName } from "./events";
import { findCompanyTier, findMembership, listCompanies, listMemberIds } from "./membership";
import { RESOURCES } from "./resource-names";
import type { TenantEnvelope } from "./tenant";
import { tenantDatabase } from "./tenant-db";
import { userStateFor } from "./user-state";
import { network, newWebhookId, postSigned, type WebhookNetwork } from "./webhooks";

export const EVENTS_QUEUE = RESOURCES.eventsQueue;
export const EVENTS_DEAD_LETTER_QUEUE = RESOURCES.eventsDeadLetterQueue;

// Events one consumer run delivers. More are announced again afterwards.
export const EVENTS_PER_RUN = 25;
// The queue tries a message 1 + 3 times (wrangler.jsonc). An event whose
// deliveries still failed after that many claims is given up on by the
// dead-letter consumer: it stays in the outbox, so poll and
// list_recent_events still show it.
export const MAX_DELIVERY_ATTEMPTS = 4;
const RETRY_DELAY_SECONDS = 60;

// The service identity the hourly sweep runs as: no person is behind it, and
// the logs say so (book lesson 20.14).
export const SWEEPER_IDENTITY = "service:event-sweeper";

// ---------------------------------------------------------------------------
// The message: just "this company has new events", with the tenant envelope.
// No event data travels on the queue; the consumer reads it from the outbox
// under that company's row-level security.

export const EventsMessage = z.strictObject({
  envelope: z.strictObject({
    orgId: z.string().min(1).max(100),
    userId: z.string().min(1).max(100),
    requestId: z.string().min(1).max(100),
  }),
});
export type EventsMessage = z.infer<typeof EventsMessage>;

// Called after a commit that may have written events. Never throws: the
// order is already saved, and the sweep covers a failed send.
export async function announceEvents(queue: Queue<EventsMessage>, envelope: TenantEnvelope): Promise<void> {
  try {
    await span("queue.send", { queue: EVENTS_QUEUE }, () => queue.send({ envelope }));
  } catch (error) {
    console.error("events: couldn't announce, the hourly sweep will", { requestId: envelope.requestId, ...safeErrorFields(error) });
  }
}

// ---------------------------------------------------------------------------
// The consumer

interface QueueMessage {
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export type EventsOutcome = "delivered" | "nothing" | "bad-message" | "retry";

export interface DeliveryReport {
  finished: number[]; // events delivered to every matching subscriber (or given up for good)
  failed: number[]; // events with a delivery worth retrying
  sent: number; // POSTs that succeeded
  duplicates: number; // deliveries skipped because they were already done
}

export async function consumeEventsMessage(message: QueueMessage, env: Env, net: WebhookNetwork = network): Promise<EventsOutcome> {
  const parsed = EventsMessage.safeParse(message.body);
  if (!parsed.success) {
    console.error("events: bad message, dropped", { issues: parsed.error.issues.length });
    message.ack();
    return "bad-message";
  }
  const { envelope } = parsed.data;
  const log = { requestId: envelope.requestId, attempt: message.attempts, announcedBy: envelope.userId };
  try {
    // Which database: the company's tier from the catalog. The person who
    // made the order may have left since; the events still belong to the
    // company, and go only to its CURRENT members (below).
    const place = await findCompanyTier(env.AUTH_DB, envelope.orgId);
    const run = tenantDatabase(env, { orgId: envelope.orgId, ...place });
    const events = await run((tx) => claimUndelivered(tx, envelope.orgId, EVENTS_PER_RUN));
    if (events.length === 0) {
      message.ack();
      return "nothing";
    }
    const report = await deliverEvents(env, envelope.orgId, events, net);
    await run(async (tx) => {
      await markPublished(tx, envelope.orgId, report.finished);
      await releaseClaims(tx, envelope.orgId, report.failed);
    });
    console.log("events: delivered", { ...log, events: events.length, sent: report.sent, duplicates: report.duplicates, failed: report.failed.length });
    // A full batch may mean more are waiting: announce again.
    if (events.length === EVENTS_PER_RUN) await announceEvents(env.EVENTS, envelope);
    if (report.failed.length > 0) {
      message.retry({ delaySeconds: RETRY_DELAY_SECONDS });
      return "retry";
    }
    message.ack();
    return "delivered";
  } catch (error) {
    console.error("events: will retry", { ...log, ...safeErrorFields(error) });
    message.retry({ delaySeconds: RETRY_DELAY_SECONDS });
    return "retry";
  }
}

// Sends each event to every current member's matching webhook subscriptions.
export async function deliverEvents(env: Env, orgId: string, events: StoredEvent[], net: WebhookNetwork = network): Promise<DeliveryReport> {
  // Authority at delivery time: the members right now, from D1. Someone
  // removed since they subscribed isn't here, so they get nothing.
  const members = await listMemberIds(env.AUTH_DB, orgId);
  const names = [...new Set(events.map((event) => event.occurrence.name))] as EventName[];
  const failed = new Set<number>();
  let sent = 0;
  let duplicates = 0;

  for (const member of members) {
    // Authority right before sending (step 16): a delivery hands company data
    // to this person's webhook, and the list above may be minutes old by the
    // time a slow receiver ahead of them has answered. Re-read their
    // membership NOW; someone removed meanwhile gets nothing. Any member may
    // receive events (the same as reading them), so the role isn't needed.
    if (!(await findMembership(env.AUTH_DB, member.userId, orgId))) {
      console.warn("events: skipped a member removed during delivery", { orgId });
      continue;
    }
    // The member's own object, named from the company and the person
    // (org:<orgId>:user:<userId>), exactly as their own requests name it.
    const state = userStateFor(env.USER_STATE, { orgId, userId: member.userId });
    for (const name of names) {
      const found = await state.webhooksFor(name, member.joinedAt);
      if (!found.ok) continue;
      for (const subscription of found.subscriptions) {
        for (const event of events) {
          const { occurrence } = event;
          if (occurrence.name !== name || !matchesArguments(name, subscription.arguments, occurrence.data)) continue;
          const begun = await state.beginDelivery(subscription.id, occurrence.eventId, newWebhookId());
          if (!begun.ok) continue;
          if (begun.state === "done") {
            duplicates++;
            continue;
          }
          const result = await postSigned(
            subscription.url,
            JSON.stringify(occurrence),
            { secret: subscription.secret, subscriptionId: subscription.id, webhookId: begun.webhookId },
            net,
          );
          if (result.ok) {
            sent++;
            await state.finishDelivery(subscription.id, occurrence.eventId);
          } else if (!result.retry) {
            // The receiver refused it for good, or its URL is no longer
            // allowed: don't try this one again. Only the category is logged,
            // never the receiver's answer.
            console.warn("events: delivery refused", { subscriptionId: subscription.id, category: result.category });
            await state.finishDelivery(subscription.id, occurrence.eventId);
          } else {
            console.warn("events: delivery failed, will retry", { subscriptionId: subscription.id, category: result.category });
            failed.add(event.seq);
          }
        }
      }
    }
  }
  return {
    finished: events.map((event) => event.seq).filter((seq) => !failed.has(seq)),
    failed: [...failed],
    sent,
    duplicates,
  };
}

// The dead-letter queue: an announcement that failed every try. Events whose
// deliveries kept failing are given up on (marked published), so they stop
// being retried; they stay in the outbox for poll and list_recent_events.
// Events that never had a try are left for the next announcement.
export async function consumeEventsDeadLetter(message: QueueMessage, env: Env): Promise<EventsOutcome> {
  const parsed = EventsMessage.safeParse(message.body);
  if (!parsed.success) {
    message.ack();
    return "bad-message";
  }
  const { envelope } = parsed.data;
  try {
    const place = await findCompanyTier(env.AUTH_DB, envelope.orgId);
    const run = tenantDatabase(env, { orgId: envelope.orgId, ...place });
    const given = await run((tx) => tx`
      UPDATE public.event_outbox SET published_at = now(), claimed_until = NULL
      WHERE org_id = ${envelope.orgId} AND published_at IS NULL AND attempts >= ${MAX_DELIVERY_ATTEMPTS}
      RETURNING event_id`);
    console.warn("events dlq: gave up on deliveries", { requestId: envelope.requestId, events: given.length });
    message.ack();
    return "delivered";
  } catch (error) {
    console.error("events dlq: will retry", { requestId: envelope.requestId, ...safeErrorFields(error) });
    message.retry({ delaySeconds: RETRY_DELAY_SECONDS });
    return "retry";
  }
}

// ---------------------------------------------------------------------------
// The hourly sweep (the cron trigger in wrangler.jsonc): announces any
// company whose events have waited more than a minute, because their
// announcement was lost or never sent. Each company is checked in its own
// tenant transaction, under its own row-level security. It runs as the
// sweeper's service identity, not as any person.

export async function sweepOutbox(env: Env): Promise<{ checked: number; announced: number }> {
  const companies = await listCompanies(env.AUTH_DB);
  let announced = 0;
  for (const company of companies) {
    try {
      // Least scope for a job with no person behind it: the sweep only reads
      // (in a READ ONLY transaction Postgres refuses any write) and sends one
      // small "this company has events" message. The delivery that follows
      // re-checks each member itself.
      const run = tenantDatabase(env, company, { readOnly: true });
      if (await run((tx) => hasStaleUndelivered(tx, company.orgId))) {
        const envelope = { orgId: company.orgId, userId: SWEEPER_IDENTITY, requestId: crypto.randomUUID() };
        await announceEvents(env.EVENTS, envelope);
        console.log("event sweep: announced undelivered events", { requestId: envelope.requestId, identity: SWEEPER_IDENTITY });
        announced++;
      }
    } catch (error) {
      // One company's database being down mustn't stop the others.
      console.error("event sweep: company skipped", safeErrorFields(error));
    }
  }
  return { checked: companies.length, announced };
}
