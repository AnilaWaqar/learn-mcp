import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deliverEvents } from "../../src/event-delivery";
import { claimUndelivered, markPublished } from "../../src/event-outbox";
import { createOrder } from "../../src/sales";
import { tenantDatabase } from "../../src/tenant-db";
import { userStateFor } from "../../src/user-state";
import type { WebhookNetwork } from "../../src/webhooks";
import type { ConnectedUser } from "../../test/auth";
import { bearer, mcpRequest, readReply, toolCall, type JsonRpcResponse } from "../../test/mcp";
import {
  ALICE_CUSTOMER,
  ALICE_MARKERS,
  ALICE_PRODUCT,
  BOB_CUSTOMER,
  BOB_MARKERS,
  BOB_PRODUCT,
  canRun,
  createCompanies,
  removeCompanies,
  type Companies,
} from "./fixture";

// Events (step 15), across companies. Alice's company is on the shared
// database, Bob's on his own. Each makes an order; then, by every way an event
// can reach someone (list_recent_events, events/poll, a webhook), neither
// company may ever see the other's event, and a duplicate delivery sends
// nothing twice.

const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;

let companies: Companies;
beforeAll(async () => {
  if (!canRun) return;
  companies = await createCompanies();
  for (const [user, customer, product] of [
    [companies.alice, ALICE_CUSTOMER, ALICE_PRODUCT],
    [companies.bob, BOB_CUSTOMER, BOB_PRODUCT],
  ] as const) {
    const made = await call(user, "create_order", { customer_email: customer, lines: [{ product, quantity: 1 }] });
    if (made.result?.isError) throw new Error(`create_order failed for ${customer}`);
  }
}, 180_000);
afterAll(async () => {
  if (canRun) await removeCompanies(companies);
});

let nextId = 27000;
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}
async function rpc(user: ConnectedUser, method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(mcpRequest(nextId++, method, params, bearer(user.token))));
}

function leaks(answer: unknown, markers: string[]): string[] {
  const text = JSON.stringify(answer);
  return markers.filter((marker) => text.includes(marker));
}

const placeOf = (who: "alice" | "bob") =>
  who === "alice"
    ? { tier: "shared" as const, databaseBinding: "HYPERDRIVE" }
    : { tier: "dedicated" as const, databaseBinding: "HYPERDRIVE_DEDICATED_1" };

describe.skipIf(!canRun)("events across companies", { timeout: 120_000 }, () => {
  it("list_recent_events shows each company only its own events", async () => {
    for (const [user, own, other] of [
      [companies.alice, "Omar Farooq", BOB_MARKERS],
      [companies.bob, "Bolt Buyer", ALICE_MARKERS],
    ] as const) {
      const reply = await call(user, "list_recent_events", { limit: 50 });
      expect(reply.result?.isError).not.toBe(true);
      const events = (reply.result?.structuredContent as { events: { data: { customer_name: string } }[] }).events;
      expect(events.length).toBeGreaterThan(0);
      expect(leaks(reply.result, [...other])).toEqual([]);
      if (own === "Bolt Buyer") expect(events.map((event) => event.data.customer_name)).toContain(own);
    }
  });

  it("events/poll shows each company only its own events", async () => {
    for (const [user, other] of [
      [companies.alice, BOB_MARKERS],
      [companies.bob, ALICE_MARKERS],
    ] as const) {
      const reply = await rpc(user, "events/poll", { name: "order.created", cursor: "0", maxEvents: 100 });
      expect((reply.result?.events as unknown[]).length).toBeGreaterThan(0);
      expect(leaks(reply.result, [...other])).toEqual([]);
    }
  });

  it("a cursor beyond a company's own events reads nothing, by either fallback", async () => {
    const recent = await call(companies.alice, "list_recent_events", { since_cursor: "999999" });
    expect(recent.result?.structuredContent).toMatchObject({ events: [], reset: true });
    const polled = await rpc(companies.bob, "events/poll", { name: "order.created", cursor: "999999" });
    expect(polled.result).toMatchObject({ events: [], truncated: true });
  });

  it("delivers Bob's events only to Bob's webhook, and a duplicate delivery sends nothing", async () => {
    const posts: { subscription: string | null; body: string }[] = [];
    const net: WebhookNetwork = {
      resolve: async () => ["93.184.215.14"],
      fetch: async (_url, init) => {
        posts.push({ subscription: new Headers(init.headers).get("x-mcp-subscription-id"), body: String(init.body) });
        return new Response("{}", { status: 200 });
      },
    };
    // Both admins subscribe to order.created, at the same URL.
    for (const user of [companies.alice, companies.bob]) {
      const saved = await userStateFor(env.USER_STATE, user).upsertWebhook({
        id: `tenancy-${user.userId}`,
        name: "order.created",
        arguments: "{}",
        url: "https://hooks.example.com/stockroom",
        secret: SECRET,
        refreshBefore: Date.now() + 3_600_000,
      });
      expect(saved.ok).toBe(true);
    }

    // A new order straight through createOrder (no queue announcement), so
    // the test's own consumer run below is the one that delivers it.
    const run = tenantDatabase(env, { orgId: companies.bob.orgId, ...placeOf("bob") });
    await run((tx) => createOrder(tx, companies.bob.orgId, BOB_CUSTOMER, [{ product: BOB_PRODUCT, quantity: 1 }], "2023-05-05"));
    const claimed = await run((tx) => claimUndelivered(tx, companies.bob.orgId, 100));
    expect(claimed.length).toBeGreaterThan(0);

    const first = await deliverEvents(env, companies.bob.orgId, claimed, net);
    expect(first.sent).toBeGreaterThan(0);
    expect(posts.every((post) => post.subscription === `tenancy-${companies.bob.userId}`)).toBe(true);
    expect(leaks(posts, ALICE_MARKERS)).toEqual([]);

    const again = await deliverEvents(env, companies.bob.orgId, claimed, net);
    expect(again).toMatchObject({ sent: 0, duplicates: first.sent });
    expect(posts.length).toBe(first.sent);
    await run((tx) => markPublished(tx, companies.bob.orgId, first.finished));
  });
});
