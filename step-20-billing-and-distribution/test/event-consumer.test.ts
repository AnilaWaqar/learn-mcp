import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  announceEvents,
  consumeEventsDeadLetter,
  consumeEventsMessage,
  deliverEvents,
  MAX_DELIVERY_ATTEMPTS,
  sweepOutbox,
  SWEEPER_IDENTITY,
  type EventsMessage,
} from "../src/event-delivery";
import { claimUndelivered, markPublished } from "../src/event-outbox";
import { createOrder } from "../src/sales";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql";
import { tenantDatabase } from "../src/tenant-db";
import { userStateFor } from "../src/user-state";
import type { WebhookNetwork } from "../src/webhooks";
import { connectUser, type ConnectedUser } from "./auth";
import { hasDatabase, owner } from "./owner";

// The events queue's consumer, its dead-letter consumer and the hourly sweep
// (step 17, prompt 3): the paths the coverage report showed no test reaching.
// event-delivery.test.ts covers a delivery that works; this file covers what
// happens when it doesn't (a receiver that is down or refuses for good, a
// database that is down, deliveries given up on) and a sweep that finds
// something to announce.

const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;

// A queue message the consumer can ack or retry, recording which it did.
function queueMessage(body: unknown) {
  const calls: { ack: number; retry: { delaySeconds?: number }[] } = { ack: 0, retry: [] };
  return {
    calls,
    message: {
      body,
      attempts: 1,
      ack: () => {
        calls.ack++;
      },
      retry: (options?: { delaySeconds?: number }) => {
        calls.retry.push(options ?? {});
      },
    },
  };
}

// The real env with one binding swapped (the same Proxy as changing-auth-db.ts).
function envWith(name: keyof Env, value: unknown): Env {
  return new Proxy(env, { get: (target, prop) => (prop === name ? value : Reflect.get(target, prop)) }) as Env;
}

// A sign-in database that is down: every query throws.
const authDown = { prepare: () => { throw new Error("D1 is unavailable"); } };

// A queue that records what it was sent, or refuses everything.
function recordingQueue() {
  const sent: EventsMessage[] = [];
  return { sent, queue: { send: async (body: EventsMessage) => void sent.push(body) } as unknown as Queue<EventsMessage> };
}
const brokenQueue = { send: async () => { throw new Error("queue unavailable"); } } as unknown as Queue<EventsMessage>;

// Every POST answered with one status.
function answering(status: number): { net: WebhookNetwork; posts: number } {
  const out = { posts: 0, net: undefined as unknown as WebhookNetwork };
  out.net = {
    resolve: async () => ["93.184.215.14"],
    fetch: async () => {
      out.posts++;
      return new Response("{}", { status });
    },
  };
  return out;
}

const envelope = (orgId: string) => ({ envelope: { orgId, userId: "user-consumer-test", requestId: crypto.randomUUID() } });

// ---------------------------------------------------------------------------
// Offline

describe("events consumers, when something is down", () => {
  it("announcing never throws: the order is saved, and the sweep covers a lost message", async () => {
    await expect(announceEvents(brokenQueue, envelope("org-x").envelope)).resolves.toBeUndefined();
  });

  it("the consumer retries in a minute when the sign-in database is down", async () => {
    const { message, calls } = queueMessage(envelope("org-x"));
    expect(await consumeEventsMessage(message, envWith("AUTH_DB", authDown))).toBe("retry");
    expect(calls).toEqual({ ack: 0, retry: [{ delaySeconds: 60 }] });
  });

  it("the dead-letter consumer drops a bad message and retries when the database is down", async () => {
    const bad = queueMessage({ envelope: { orgId: "org-x" } }); // no userId or requestId
    expect(await consumeEventsDeadLetter(bad.message, env)).toBe("bad-message");
    expect(bad.calls.ack).toBe(1);

    const { message, calls } = queueMessage(envelope("org-x"));
    expect(await consumeEventsDeadLetter(message, envWith("AUTH_DB", authDown))).toBe("retry");
    expect(calls).toEqual({ ack: 0, retry: [{ delaySeconds: 60 }] });
  });
});

// ---------------------------------------------------------------------------
// With the database

let dana: ConnectedUser; // an admin; her company has the demo data and one webhook
const shared = { tier: "shared" as const, databaseBinding: "HYPERDRIVE" };
const run = () => tenantDatabase(env, { orgId: dana.orgId, ...shared });

beforeAll(async () => {
  if (!hasDatabase) return;
  dana = await connectUser("Consumer Dana");
  await owner().begin(async (tx) => {
    for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [dana.orgId, DEMO_ORG]);
  });
  const saved = await userStateFor(env.USER_STATE, dana).upsertWebhook({
    id: `sub-${dana.userId}`,
    name: "order.created",
    arguments: "{}",
    url: "https://hooks.example.com/dana",
    secret: SECRET,
    refreshBefore: Date.now() + 60 * 60 * 1000,
  });
  expect(saved.ok).toBe(true);
});

afterAll(async () => {
  if (!hasDatabase) return;
  await owner().begin(async (tx) => {
    for (const table of ["event_outbox", "order_items", "orders", "customers", "products", "categories", "company_settings"]) {
      await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [dana.orgId]);
    }
  });
});

// Publishes whatever is waiting, so each test starts with an empty queue.
async function clearOutbox() {
  await owner()`UPDATE public.event_outbox SET published_at = now(), claimed_until = NULL WHERE org_id = ${dana.orgId} AND published_at IS NULL`;
}

async function newOrder(day: string) {
  await run()((tx) => createOrder(tx, dana.orgId, "sara.malik@example.com", [{ product: "Desk lamp", quantity: 1 }], day));
}

describe.skipIf(!hasDatabase)("events consumers, with the database", { timeout: 120_000 }, () => {
  it("retries the message when a receiver is down, and frees the events for that retry", async () => {
    await clearOutbox();
    await newOrder("2023-05-02");
    const { net } = answering(503);
    const { message, calls } = queueMessage(envelope(dana.orgId));
    expect(await consumeEventsMessage(message, env, net)).toBe("retry");
    expect(calls).toEqual({ ack: 0, retry: [{ delaySeconds: 60 }] });
    // Released, not published: the retry can claim them again at once.
    const [row] = await owner()<{ waiting: string }[]>`
      SELECT count(*)::text AS waiting FROM public.event_outbox
      WHERE org_id = ${dana.orgId} AND published_at IS NULL AND claimed_until IS NULL`;
    expect(Number(row?.waiting)).toBeGreaterThan(0);
  });

  it("finishes an event a receiver refuses for good (410), without a retry", async () => {
    await clearOutbox();
    await newOrder("2023-05-03");
    const claimed = await run()((tx) => claimUndelivered(tx, dana.orgId, 100));
    const gone = answering(410);
    const report = await deliverEvents(env, dana.orgId, claimed, gone.net);
    expect(gone.posts).toBeGreaterThan(0);
    expect(report.sent).toBe(0);
    expect(report.failed).toEqual([]);
    expect(report.finished.sort()).toEqual(claimed.map((event) => event.seq).sort());
    await run()((tx) => markPublished(tx, dana.orgId, report.finished));
  });

  it("the dead-letter consumer gives up only on events tried the most times", async () => {
    await clearOutbox();
    await newOrder("2023-05-04");
    await newOrder("2023-05-05");
    // One event has used every try, the other none.
    const rows = await owner()<{ org_seq: string }[]>`
      SELECT org_seq::text FROM public.event_outbox WHERE org_id = ${dana.orgId} AND published_at IS NULL ORDER BY org_seq`;
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const [triedOut, fresh] = [rows[0]!.org_seq, rows.at(-1)!.org_seq];
    await owner()`UPDATE public.event_outbox SET attempts = ${MAX_DELIVERY_ATTEMPTS} WHERE org_id = ${dana.orgId} AND org_seq = ${triedOut}`;

    const { message, calls } = queueMessage(envelope(dana.orgId));
    expect(await consumeEventsDeadLetter(message, env)).toBe("delivered");
    expect(calls.ack).toBe(1);
    const after = await owner()<{ org_seq: string; published: boolean }[]>`
      SELECT org_seq::text, published_at IS NOT NULL AS published FROM public.event_outbox
      WHERE org_id = ${dana.orgId} AND org_seq IN (${triedOut}, ${fresh})`;
    expect(Object.fromEntries(after.map((row) => [row.org_seq, row.published]))).toEqual({ [triedOut]: true, [fresh]: false });
  });

  it("the sweep announces a company whose events have waited, as its own service identity", async () => {
    await clearOutbox();
    await newOrder("2023-05-06");
    // Make the waiting event older than a minute, as if its announcement was lost.
    await owner()`UPDATE public.event_outbox SET occurred_at = now() - interval '5 minutes', claimed_until = NULL
      WHERE org_id = ${dana.orgId} AND published_at IS NULL`;
    const { sent, queue } = recordingQueue();
    const report = await sweepOutbox(envWith("EVENTS", queue));
    expect(report.announced).toBeGreaterThanOrEqual(1);
    const mine = sent.filter((body) => body.envelope.orgId === dana.orgId);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.envelope.userId).toBe(SWEEPER_IDENTITY);
    await clearOutbox();
  });
});
