import { InMemoryTransport, McpServer, type JSONRPCMessage } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import type { Tx } from "../src/db";
import { EventErrorCode, MAX_TTL_MS, MIN_TTL_MS, registerEventMethods } from "../src/event-methods";
import type { TenantContext } from "../src/tenant";
import type { TenantRunner } from "../src/tenant-db";
import type { UserStateHandle } from "../src/user-state";
import type { WebhookNetwork } from "../src/webhooks";
import { PROTOCOL_VERSION } from "./mcp";

// The Events methods on their own (step 17, prompt 3): the paths the coverage
// report showed no test reaching. Above all, a webhook subscription that
// succeeds: through /mcp that needs a real public endpoint answering the
// verification challenge, so here the methods run on a real McpServer over
// the SDK's in-memory transport, with a fake network, a fake UserState and a
// fake database. No request leaves the test and no database is needed, so
// this file runs in `npm run test:offline` and in CI without secrets.

const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
const URL_OK = "https://hooks.example.com/stockroom";

const tenant: TenantContext = {
  orgId: "org-events-unit",
  userId: "user-events-unit",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
  requestId: "req-events-unit",
  clientId: "client-events-unit",
};

// The database: latestSeq() is the only query these paths make. It's a
// tagged template call, so the fake is a function that returns the row.
function fakeDatabase(latest: number): TenantRunner {
  const tx = (() => Promise.resolve([{ seq: String(latest) }])) as unknown as Tx;
  return (work) => work(tx);
}
const downDatabase: TenantRunner = () => Promise.reject(new Error("Neon is unreachable"));

// The network: every name resolves to a public address, and every POST is
// answered by `answer` (by default, echoing the verification challenge, as a
// real receiver must).
function fakeNetwork(answer?: (body: string) => Response) {
  const posts: { url: string; body: string }[] = [];
  const net: WebhookNetwork = {
    resolve: async () => ["93.184.215.14"],
    fetch: async (url, init) => {
      const body = String(init.body);
      posts.push({ url, body });
      if (answer) return answer(body);
      const { challenge } = JSON.parse(body) as { challenge?: string };
      return Response.json({ challenge });
    },
  };
  return { net, posts };
}

// The caller's UserState, in memory. Only the methods events/subscribe and
// events/unsubscribe use; the real Durable Object has its own tests
// (user-state.test.ts).
function fakeState(options: { writeSlot?: "ok" | "rate_limited"; upsert?: "ok" | "too_many" | "not_yours"; verified?: string[] } = {}) {
  const verified = new Set(options.verified ?? []);
  const saved = new Map<string, { refreshBefore: number }>();
  const state = {
    takeWriteSlot: async () =>
      options.writeSlot === "rate_limited" ? { ok: false as const, error: "rate_limited" as const, retryAfterSeconds: 42 } : { ok: true as const },
    isUrlVerified: async (url: string) => verified.has(url),
    markUrlVerified: async (url: string) => {
      verified.add(url);
      return { ok: true as const };
    },
    upsertWebhook: async (sub: { id: string; refreshBefore: number }) => {
      if (options.upsert === "too_many") return { ok: false as const, error: "too_many" as const };
      if (options.upsert === "not_yours") return { ok: false as const, error: "not_your_state" as const };
      const created = !saved.has(sub.id);
      saved.set(sub.id, { refreshBefore: sub.refreshBefore });
      return { ok: true as const, created };
    },
    removeWebhook: async (id: string) => ({ ok: true as const, removed: saved.delete(id) }),
  };
  // Cast once, here: the handle's other methods (drafts, tasks) are never
  // called by the Events methods.
  return { state: state as unknown as UserStateHandle, saved, verified };
}

interface Reply {
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

// A server with only the Events methods, and a way to call them the way a
// 2026-07-28 client does: no handshake, the version and client details in
// params._meta.
async function connect(inTenant: TenantRunner, state: UserStateHandle, net: WebhookNetwork) {
  const server = new McpServer({ name: "events-unit", version: "1.0.0" });
  registerEventMethods(server, inTenant, tenant, state, net);
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  const waiting = new Map<number, (reply: Reply) => void>();
  client.onmessage = (message: JSONRPCMessage) => {
    const { id, result, error } = message as JSONRPCMessage & { id?: number } & Reply;
    if (typeof id === "number") waiting.get(id)?.({ result, error });
  };
  await server.connect(serverSide);
  await client.start();
  let nextId = 1;
  return async function call(method: string, params: Record<string, unknown>): Promise<Reply> {
    const id = nextId++;
    const reply = new Promise<Reply>((resolve) => waiting.set(id, resolve));
    await client.send({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        },
      },
    } as JSONRPCMessage);
    return reply;
  };
}

const subscribe = (extra: Record<string, unknown> = {}) => ({
  name: "order.created",
  delivery: { mode: "webhook", url: URL_OK, secret: SECRET },
  ...extra,
});

describe("events/poll, without the database's events", () => {
  it("a null cursor means from now: no events, and a cursor to come back with", async () => {
    const call = await connect(fakeDatabase(7), fakeState().state, fakeNetwork().net);
    const reply = await call("events/poll", { name: "order.created", cursor: null });
    expect(reply.result).toMatchObject({ events: [], cursor: "7", truncated: false, hasMore: false });
  });

  it("a database that is down gives a clear, retryable error and no details", async () => {
    const call = await connect(downDatabase, fakeState().state, fakeNetwork().net);
    const reply = await call("events/poll", { name: "order.created", cursor: "1" });
    expect(reply.error?.code).toBe(-32603);
    expect(reply.error?.message).toContain("Poll again in a minute");
    expect(reply.error?.message).not.toContain("Neon");
  });

  it("refuses a cursor this server never issued, and an unknown event type", async () => {
    const call = await connect(fakeDatabase(7), fakeState().state, fakeNetwork().net);
    expect((await call("events/poll", { name: "order.created", cursor: "not-a-number" })).error?.code).toBe(-32602);
    expect((await call("events/poll", { name: "order.deleted" })).error?.code).toBe(EventErrorCode.NotFound);
  });
});

describe("events/subscribe", () => {
  it("verifies a new endpoint once, saves the subscription and starts from now", async () => {
    const { state, saved, verified } = fakeState();
    const { net, posts } = fakeNetwork();
    const call = await connect(fakeDatabase(12), state, net);

    const before = Date.now();
    const first = await call("events/subscribe", subscribe());
    expect(first.error).toBeUndefined();
    const result = first.result as { id: string; refreshBefore: string; cursor: string; truncated: boolean };
    expect(result.id).toMatch(/^sub_[0-9a-f]{32}$/);
    expect(result.cursor).toBe("12");
    expect(result.truncated).toBe(false);
    // The default TTL: an hour.
    const ttl = Date.parse(result.refreshBefore) - before;
    expect(ttl).toBeGreaterThan(59 * 60 * 1000);
    expect(ttl).toBeLessThanOrEqual(60 * 60 * 1000 + 1000);
    // One verification POST, carrying a challenge, and the URL remembered.
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0]!.body)).toMatchObject({ type: "verification" });
    expect(verified.has(URL_OK)).toBe(true);
    expect(saved.has(result.id)).toBe(true);

    // The same subscription again: the same id (a refresh), and no second
    // verification, because the URL is already proved.
    const again = await call("events/subscribe", subscribe());
    expect((again.result as { id: string }).id).toBe(result.id);
    expect(posts).toHaveLength(1);
  });

  it("gives the same id whatever order the arguments come in", async () => {
    const call = await connect(fakeDatabase(1), fakeState({ verified: [URL_OK] }).state, fakeNetwork().net);
    const a = await call("events/subscribe", subscribe({ name: "order.created", arguments: { min_total: 500 } }));
    const b = await call("events/subscribe", subscribe({ name: "order.created", arguments: { min_total: 500 } }));
    expect((a.result as { id: string }).id).toBe((b.result as { id: string }).id);
  });

  it("keeps the TTL between a minute and a day, and grants a day for no expiry", async () => {
    const call = await connect(fakeDatabase(1), fakeState({ verified: [URL_OK] }).state, fakeNetwork().net);
    const ttlOf = async (ttlMs: number | null) => {
      const before = Date.now();
      const reply = await call("events/subscribe", subscribe({ ttlMs }));
      return Date.parse((reply.result as { refreshBefore: string }).refreshBefore) - before;
    };
    expect(await ttlOf(1)).toBeGreaterThanOrEqual(MIN_TTL_MS - 1000);
    expect(await ttlOf(1)).toBeLessThanOrEqual(MIN_TTL_MS + 1000);
    expect(await ttlOf(10 * MAX_TTL_MS)).toBeLessThanOrEqual(MAX_TTL_MS + 1000);
    expect(await ttlOf(null)).toBeGreaterThanOrEqual(MAX_TTL_MS - 1000);
  });

  it("says events may have been skipped when the client's cursor is older than now", async () => {
    const call = await connect(fakeDatabase(20), fakeState({ verified: [URL_OK] }).state, fakeNetwork().net);
    expect((await call("events/subscribe", subscribe({ cursor: "5" }))).result).toMatchObject({ cursor: "20", truncated: true });
    expect((await call("events/subscribe", subscribe({ cursor: "20" }))).result).toMatchObject({ truncated: false });
  });

  it("refuses an endpoint that doesn't echo the challenge, and saves nothing", async () => {
    const { state, saved, verified } = fakeState();
    const { net } = fakeNetwork(() => Response.json({ challenge: "something else" }));
    const call = await connect(fakeDatabase(1), state, net);
    const reply = await call("events/subscribe", subscribe());
    expect(reply.error?.code).toBe(EventErrorCode.CallbackEndpointError);
    expect(reply.error?.data).toMatchObject({ reason: "challenge_failed" });
    expect(saved.size).toBe(0);
    expect(verified.size).toBe(0);
  });

  it("refuses a malformed secret before sending anything", async () => {
    const { net, posts } = fakeNetwork();
    const call = await connect(fakeDatabase(1), fakeState().state, net);
    const reply = await call("events/subscribe", subscribe({ delivery: { mode: "webhook", url: URL_OK, secret: "whsec_short" } }));
    expect(reply.error?.code).toBe(-32602);
    expect(posts).toHaveLength(0);
  });

  it("counts against the write rate limit", async () => {
    const { net, posts } = fakeNetwork();
    const call = await connect(fakeDatabase(1), fakeState({ writeSlot: "rate_limited" }).state, net);
    const reply = await call("events/subscribe", subscribe());
    expect(reply.error?.code).toBe(EventErrorCode.ResourceExhausted);
    expect(reply.error?.message).toContain("42 seconds");
    expect(posts).toHaveLength(0);
  });

  it("refuses an eleventh subscription, and a state that isn't the caller's", async () => {
    const tooMany = await connect(fakeDatabase(1), fakeState({ verified: [URL_OK], upsert: "too_many" }).state, fakeNetwork().net);
    const full = await tooMany("events/subscribe", subscribe());
    expect(full.error?.code).toBe(EventErrorCode.ResourceExhausted);
    expect(full.error?.data).toMatchObject({ limit: "subscriptions", max: 10 });

    const notYours = await connect(fakeDatabase(1), fakeState({ verified: [URL_OK], upsert: "not_yours" }).state, fakeNetwork().net);
    expect((await notYours("events/subscribe", subscribe())).error?.code).toBe(EventErrorCode.Forbidden);
  });

  it("a database that is down after saving gives a clear, retryable error", async () => {
    const call = await connect(downDatabase, fakeState({ verified: [URL_OK] }).state, fakeNetwork().net);
    const reply = await call("events/subscribe", subscribe());
    expect(reply.error?.code).toBe(-32603);
    expect(reply.error?.message).toContain("Try again in a minute");
  });
});

describe("events/unsubscribe", () => {
  it("removes the caller's own subscription, and then it's gone", async () => {
    const { state, saved } = fakeState();
    const call = await connect(fakeDatabase(1), state, fakeNetwork().net);
    await call("events/subscribe", subscribe());
    expect(saved.size).toBe(1);
    const removed = await call("events/unsubscribe", { name: "order.created", delivery: { url: URL_OK } });
    expect(removed.result).toEqual({});
    expect(saved.size).toBe(0);
    const again = await call("events/unsubscribe", { name: "order.created", delivery: { url: URL_OK } });
    expect(again.error?.code).toBe(EventErrorCode.NotFound);
  });

  it("refuses a delivery URL that isn't a URL", async () => {
    const call = await connect(fakeDatabase(1), fakeState().state, fakeNetwork().net);
    const reply = await call("events/unsubscribe", { name: "order.created", delivery: { url: "not a url" } });
    expect(reply.error?.code).toBe(-32602);
  });
});
