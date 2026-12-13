// The Events extension's methods (step 15): events/list, events/poll,
// events/subscribe and events/unsubscribe, written by hand with
// setRequestHandler because the MCP SDK (2.4.0) has no Events support yet,
// the same way step 14 wrote tasks/get.
//
// They arrive on /mcp like every other request, so index.ts has already
// checked the token and resolved the tenant, and this server was built for
// that tenant. Nothing here takes a company or a user id: the company and the
// person come from the verified token, and every read of the outbox runs in
// the tenant's transaction under row-level security.
//
// Delivery modes: poll and webhook. Push (events/stream) isn't offered, so
// this server never registers it, and a client asking for it gets
// -32601 (method not found), as for any method a server doesn't have.
import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { safeErrorFields } from "./errors";
import { latestSeq, readEvents } from "./event-outbox";
import {
  EVENTS_EXTENSION,
  eventTypeDescriptors,
  isEventName,
  parseArguments,
  type EventName,
  type OrderCreatedArguments,
} from "./events";
import type { TenantContext } from "./tenant";
import type { TenantRunner } from "./tenant-db";
import type { UserStateHandle } from "./user-state";
import { checkCallbackUrl, secretBytes, verifyEndpoint, type WebhookNetwork, network } from "./webhooks";

// The Events spec's error codes (general-purpose, from the core schema).
export const EventErrorCode = {
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026,
  CallbackEndpointError: -32027,
} as const;

// How often a poll client should come back when nothing is waiting.
export const NEXT_POLL_MS = 30_000;
export const DEFAULT_POLL_EVENTS = 50;
export const MAX_POLL_EVENTS = 100;
// Webhook subscriptions: the TTL granted. A client that asks for no expiry
// gets a day: this server doesn't promise to keep subscriptions forever.
export const DEFAULT_TTL_MS = 60 * 60 * 1000;
export const MIN_TTL_MS = 60 * 1000;
export const MAX_TTL_MS = 24 * 60 * 60 * 1000;

const eventName = z.string().min(1).max(100);
const args = z.record(z.string(), z.unknown()).optional();
const cursor = z.string().max(40).nullable().optional();
const maxAgeMs = z.number().int().positive().max(365 * 24 * 60 * 60 * 1000).optional();

const pollParams = z.object({
  name: eventName,
  arguments: args,
  cursor,
  maxAgeMs,
  maxEvents: z.number().int().min(1).max(MAX_POLL_EVENTS).optional(),
});
const subscribeParams = z.object({
  name: eventName,
  arguments: args,
  delivery: z.object({
    mode: z.string().max(20).optional(),
    url: z.string().max(2000),
    secret: z.string().max(200),
  }),
  cursor,
  maxAgeMs,
  // null asks for no expiry; this server grants at most a day.
  ttlMs: z.number().int().positive().nullable().optional(),
});
const unsubscribeParams = z.object({
  name: eventName,
  arguments: args,
  delivery: z.object({ url: z.string().max(2000) }),
});

const listResult = z.object({ events: z.array(z.record(z.string(), z.unknown())), nextCursor: z.string().optional() });
const pollResult = z.object({
  events: z.array(z.record(z.string(), z.unknown())),
  cursor: z.string().nullable(),
  truncated: z.boolean(),
  hasMore: z.boolean(),
  nextPollMs: z.number().int(),
});
const subscribeResult = z.object({
  id: z.string(),
  refreshBefore: z.string().nullable(),
  cursor: z.string().nullable(),
  truncated: z.boolean(),
});
const emptyResult = z.object({});

function notFoundEvent(name: string): ProtocolError {
  return new ProtocolError(EventErrorCode.NotFound, `NotFound: no event type named "${name.slice(0, 100)}". Call events/list.`, { kind: "event" });
}

function invalid(message: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, message);
}

// The event name and its arguments, checked. Arguments are returned in a
// canonical form (keys sorted), so the same subscription always has the same
// key however a client orders them.
function checkSubscription(name: string, raw: unknown): { name: EventName; args: Record<string, unknown>; canonical: string } {
  if (!isEventName(name)) throw notFoundEvent(name);
  const parsed = parseArguments(name, raw);
  if (!parsed.ok) throw invalid(`InvalidParams: the arguments don't match ${name}'s inputSchema. ${parsed.error}`);
  const value = parsed.value as Record<string, unknown>;
  const sorted = Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  return { name, args: sorted, canonical: JSON.stringify(sorted) };
}

// A cursor is the company's event number as text. Anything else wasn't
// issued by this server.
function parseCursor(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!/^\d{1,15}$/.test(value)) throw invalid("InvalidParams: this cursor wasn't issued by this server. Start again with cursor null.");
  return Number(value);
}

// The subscription's id: a hash of who, where, what and with which
// arguments, so it's the same across refreshes and server restarts, and is
// a routing handle, never something a client can use as input.
async function subscriptionId(tenant: TenantContext, url: string, name: string, canonicalArgs: string): Promise<string> {
  const key = JSON.stringify([tenant.orgId, tenant.userId, url, name, canonicalArgs]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return `sub_${[...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function registerEventMethods(
  server: McpServer,
  inTenant: TenantRunner,
  tenant: TenantContext,
  state: UserStateHandle,
  net: WebhookNetwork = network,
): void {
  // Listed in server/discover: capabilities.extensions["io.modelcontextprotocol/events"] = {}.
  // listChanged stays off: the two event types are fixed.
  server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });

  // events/list: the catalog. The same for every company; what differs is
  // which events each company's subscriptions can ever see.
  server.server.setRequestHandler(
    "events/list",
    { params: z.object({ cursor: z.string().max(100).optional() }), result: listResult },
    async () => ({ events: eventTypeDescriptors() }),
  );

  // events/poll: this company's events after the cursor. No subscribe step
  // and no state per client: the cursor is all the server needs, which suits
  // a stateless Worker.
  server.server.setRequestHandler("events/poll", { params: pollParams, result: pollResult }, async (params) => {
    const { name, args } = checkSubscription(params.name, params.arguments);
    const after = parseCursor(params.cursor);
    try {
      return await inTenant(async (tx) => {
        const latest = await latestSeq(tx, tenant.orgId);
        // A null cursor means "from now": no events, and a cursor to come back with.
        if (after === null) {
          return { events: [], cursor: String(latest), truncated: false, hasMore: false, nextPollMs: NEXT_POLL_MS };
        }
        // A cursor beyond anything this company has (another company's, or a
        // made-up one) can't be served from: start again from now, and say so.
        if (after > latest) {
          return { events: [], cursor: String(latest), truncated: true, hasMore: false, nextPollMs: NEXT_POLL_MS };
        }
        const minTotal = name === "order.created" ? (args as OrderCreatedArguments).min_total : undefined;
        const read = await readEvents(tx, tenant.orgId, {
          after,
          names: [name],
          limit: params.maxEvents ?? DEFAULT_POLL_EVENTS,
          ...(minTotal === undefined ? {} : { minTotal }),
          ...(params.maxAgeMs === undefined ? {} : { notBefore: new Date(Date.now() - params.maxAgeMs) }),
        });
        const last = read.events.at(-1)?.seq;
        // With more waiting, the cursor stops at the last event returned;
        // otherwise it moves to "now", past events of other types too.
        const next = read.hasMore ? (last ?? after) : latest;
        return {
          // A poll result carries its cursor once, at the top.
          events: read.events.map(({ occurrence }) => {
            const { cursor: _position, ...rest } = occurrence;
            return rest;
          }),
          cursor: String(next),
          truncated: read.skippedOld,
          hasMore: read.hasMore,
          nextPollMs: NEXT_POLL_MS,
        };
      });
    } catch (error) {
      console.error("events/poll: database error", { requestId: tenant.requestId, ...safeErrorFields(error) });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "events/poll: the database is unavailable. Poll again in a minute.");
    }
  });

  // events/subscribe: a webhook subscription, kept in the caller's own
  // UserState. Calling it again with the same key refreshes it.
  server.server.setRequestHandler("events/subscribe", { params: subscribeParams, result: subscribeResult }, async (params) => {
    const { name, canonical } = checkSubscription(params.name, params.arguments);
    if (params.delivery.mode !== undefined && params.delivery.mode !== "webhook") {
      throw new ProtocolError(EventErrorCode.Unsupported, "Unsupported: events/subscribe is for webhook delivery only. Use events/poll to poll.", {
        feature: "deliveryMode",
        value: params.delivery.mode.slice(0, 20),
      });
    }
    if (!secretBytes(params.delivery.secret)) {
      throw invalid("InvalidParams: delivery.secret must be whsec_ followed by base64 of 24 to 64 random bytes.");
    }
    // Every subscribe can make this server send a request, so it counts
    // against the caller's write rate limit (step 11).
    const slot = await state.takeWriteSlot();
    if (!slot.ok) {
      throw new ProtocolError(
        EventErrorCode.ResourceExhausted,
        slot.error === "rate_limited" ? `ResourceExhausted: too many writes; try again in ${slot.retryAfterSeconds} seconds.` : "Forbidden",
        { limit: "rate" },
      );
    }
    // The URL, checked in our own code (https, a public host, every address
    // it resolves to public).
    const checked = await checkCallbackUrl(params.delivery.url, net);
    if (!checked.ok) {
      if (checked.reason.includes("couldn't be looked up")) {
        throw new ProtocolError(EventErrorCode.CallbackEndpointError, `CallbackEndpointError: ${checked.reason}`, { reason: "connection_refused" });
      }
      throw invalid(`InvalidParams: ${checked.reason}`);
    }
    const url = checked.url.toString();
    const id = await subscriptionId(tenant, url, name, canonical);

    // Prove the endpoint wants our events before the first delivery, once
    // per person and URL.
    if (!(await state.isUrlVerified(url))) {
      const verified = await verifyEndpoint(url, params.delivery.secret, id, net);
      if (!verified.ok) {
        throw new ProtocolError(
          EventErrorCode.CallbackEndpointError,
          "CallbackEndpointError: the callback endpoint didn't answer the verification challenge.",
          { reason: verified.category },
        );
      }
      await state.markUrlVerified(url);
    }

    const ttl = params.ttlMs === null ? MAX_TTL_MS : Math.min(Math.max(params.ttlMs ?? DEFAULT_TTL_MS, MIN_TTL_MS), MAX_TTL_MS);
    const refreshBefore = Date.now() + ttl;
    const saved = await state.upsertWebhook({ id, name, arguments: canonical, url, secret: params.delivery.secret, refreshBefore });
    if (!saved.ok) {
      if (saved.error === "too_many") {
        throw new ProtocolError(EventErrorCode.ResourceExhausted, "ResourceExhausted: you already have the most webhook subscriptions allowed. Unsubscribe one first.", {
          limit: "subscriptions",
          max: 10,
        });
      }
      throw new ProtocolError(EventErrorCode.Forbidden, "Forbidden");
    }

    let latest: number;
    try {
      latest = await inTenant((tx) => latestSeq(tx, tenant.orgId));
    } catch (error) {
      console.error("events/subscribe: database error", { requestId: tenant.requestId, ...safeErrorFields(error) });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "events/subscribe: the database is unavailable. Try again in a minute.");
    }
    // Webhook delivery starts from now. A client that sent an older cursor
    // is told events may have been skipped (they can be read with
    // events/poll or list_recent_events).
    const sent = parseCursor(params.cursor);
    console.log("events/subscribe", { requestId: tenant.requestId, subscriptionId: id, name, created: saved.created });
    return {
      id,
      refreshBefore: new Date(refreshBefore).toISOString(),
      cursor: String(latest),
      truncated: sent !== null && sent < latest,
    };
  });

  // events/unsubscribe: removes the caller's own subscription, found by the
  // same key. Someone else's can't be named: the key includes the caller.
  server.server.setRequestHandler("events/unsubscribe", { params: unsubscribeParams, result: emptyResult }, async (params) => {
    const { name, canonical } = checkSubscription(params.name, params.arguments);
    let url: string;
    try {
      url = new URL(params.delivery.url).toString();
    } catch {
      throw invalid("InvalidParams: delivery.url isn't a valid URL.");
    }
    const id = await subscriptionId(tenant, url, name, canonical);
    const removed = await state.removeWebhook(id);
    if (!removed.ok || !removed.removed) {
      throw new ProtocolError(EventErrorCode.NotFound, "NotFound: no such subscription.", { kind: "subscription" });
    }
    return {};
  });
}
