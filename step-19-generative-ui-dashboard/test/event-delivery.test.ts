import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deliverEvents, sweepOutbox } from "../src/event-delivery";
import { claimUndelivered, markPublished, readEvents, type StoredEvent } from "../src/event-outbox";
import { createOrder } from "../src/sales";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql";
import { tenantDatabase } from "../src/tenant-db";
import { userStateFor } from "../src/user-state";
import { checkCallbackUrl, checkUrlShape, isPrivateIpv4, isPrivateIpv6, postSigned, readCapped, type WebhookNetwork } from "../src/webhooks";
import { connectUser, type ConnectedUser } from "./auth";
import { envChangingMembership } from "./changing-auth-db";
import { bearer, mcpRequest, readReply, toolCall } from "./mcp";
import { hasDatabase, owner } from "./owner";

// Events (step 15): the transactional outbox, the monthly target, polling,
// the webhook URL checks and delivery. Delivery runs deliverEvents directly
// with a fake network, so no request ever leaves the test.

const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;

// A stand-in for the internet: names resolve to what the test says, and every
// POST is recorded and answered with `status`.
function fakeNetwork(addresses: Record<string, string[]> = {}, status = 200) {
  const posts: { url: string; headers: Headers; body: string }[] = [];
  const net: WebhookNetwork = {
    resolve: async (host) => addresses[host] ?? ["93.184.215.14"],
    fetch: async (url, init) => {
      posts.push({ url, headers: new Headers(init.headers), body: String(init.body) });
      return new Response("{}", { status });
    },
  };
  return { net, posts };
}

// ---------------------------------------------------------------------------
// Offline: the URL checks

describe("webhook URL checks", () => {
  it("refuses http, odd ports, user info, local names and private addresses", () => {
    for (const url of [
      "http://hooks.example.com/x",
      "https://hooks.example.com:8443/x",
      "https://user:pass@hooks.example.com/x",
      "https://localhost/x",
      "https://intranet/x",
      "https://127.0.0.1/x",
      "https://10.1.2.3/x",
      "https://169.254.169.254/latest/meta-data",
      "https://192.168.0.10/x",
      "https://[::1]/x",
      "https://[fd00::1]/x",
      "not a url",
    ]) {
      expect(checkUrlShape(url).ok, url).toBe(false);
    }
    expect(checkUrlShape("https://hooks.example.com/stockroom").ok).toBe(true);
  });

  it("knows the private ranges", () => {
    expect(["10.0.0.1", "172.16.0.1", "192.168.1.1", "127.0.0.1", "169.254.1.1", "100.64.0.1", "0.0.0.0"].every(isPrivateIpv4)).toBe(true);
    expect(isPrivateIpv4("93.184.215.14")).toBe(false);
    expect(["::1", "fe80::1", "fc00::1", "::ffff:10.0.0.1"].every(isPrivateIpv6)).toBe(true);
    expect(isPrivateIpv6("2606:4700::1111")).toBe(false);
  });

  // Step 16 (SECURITY.md R9): the gaps the threat model found.
  it("refuses a trailing-dot local name and a Teredo address", async () => {
    for (const url of ["https://localhost./x", "https://printer.local./x", "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/x"]) {
      expect(checkUrlShape(url).ok, url).toBe(false);
    }
    expect(isPrivateIpv6("2001::1")).toBe(true);
    // And a public name whose only address is a Teredo one.
    const { net } = fakeNetwork({ "tunnel.example.com": ["2001:0:4136:e378:8000:63bf:3fff:fdd2"] });
    expect((await checkCallbackUrl("https://tunnel.example.com/hook", net)).ok).toBe(false);
  });

  it("reads only a small piece of a receiver's answer, however much it sends", async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new TextEncoder().encode("x".repeat(1024)));
      },
    });
    const text = await readCapped(new Response(endless), 2000);
    expect(text).toHaveLength(2000);
    expect(pulled).toBeLessThan(10); // it stopped, instead of reading forever
  });

  it("refuses a public name that resolves to a private address", async () => {
    const { net } = fakeNetwork({ "sneaky.example.com": ["93.184.215.14", "10.0.0.5"] });
    const check = await checkCallbackUrl("https://sneaky.example.com/hook", net);
    expect(check.ok).toBe(false);
  });

  it("never follows a redirect, and signs what it sends", async () => {
    const { net, posts } = fakeNetwork({}, 302);
    const result = await postSigned("https://hooks.example.com/x", "{}", { secret: SECRET, subscriptionId: "sub", webhookId: "msg_1" }, net);
    expect(result).toEqual({ ok: false, retry: false, category: "redirect_refused" });
    expect(posts[0]?.headers.get("webhook-signature")).toMatch(/^v1,/);
    expect(posts[0]?.headers.get("x-mcp-subscription-id")).toBe("sub");
  });
});

// ---------------------------------------------------------------------------
// With the database

let ana: ConnectedUser; // an admin; her company has the demo data
let ben: ConnectedUser; // an admin of another company, also with the demo data

beforeAll(async () => {
  if (!hasDatabase) return;
  ana = await connectUser("Events Ana");
  ben = await connectUser("Events Ben");
  await owner().begin(async (tx) => {
    for (const company of [ana, ben]) {
      for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [company.orgId, DEMO_ORG]);
    }
  });
});

afterAll(async () => {
  if (!hasDatabase) return;
  await owner().begin(async (tx) => {
    for (const company of [ana, ben]) {
      for (const table of ["event_outbox", "order_items", "orders", "customers", "products", "categories", "company_settings"]) {
        await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [company.orgId]);
      }
    }
  });
});

const shared = { tier: "shared" as const, databaseBinding: "HYPERDRIVE" };
const runFor = (orgId: string) => tenantDatabase(env, { orgId, ...shared });

async function eventsOf(orgId: string): Promise<StoredEvent[]> {
  return (await runFor(orgId)((tx) => readEvents(tx, orgId, { after: 0, names: ["order.created", "sales.threshold_reached"], limit: 100 }))).events;
}

let nextId = 1;
async function rpc(user: ConnectedUser, method: string, params: Record<string, unknown>) {
  return readReply(await exports.default.fetch(mcpRequest(nextId++, method, params, bearer(user.token))));
}

// The demo data has no orders in 2023, so a month there starts at zero.
describe.skipIf(!hasDatabase)("the outbox", { timeout: 90_000 }, () => {
  it("writes order.created with the order, and nothing when the order rolls back", async () => {
    const before = (await eventsOf(ana.orgId)).length;
    const made = await runFor(ana.orgId)((tx) => createOrder(tx, ana.orgId, "sara.malik@example.com", [{ product: "Desk lamp", quantity: 1 }], "2023-01-10"));
    const after = await eventsOf(ana.orgId);
    expect(after.length).toBe(before + 1);
    expect(after.at(-1)?.occurrence).toMatchObject({ eventId: `order.created:${made.order_id}`, name: "order.created", data: { order_id: made.order_id, total: made.total } });

    // The same order, but the transaction fails after it: no order, no event.
    await expect(
      runFor(ana.orgId)(async (tx) => {
        await createOrder(tx, ana.orgId, "sara.malik@example.com", [{ product: "Desk lamp", quantity: 1 }], "2023-01-11");
        throw new Error("rolled back on purpose");
      }),
    ).rejects.toThrow("rolled back on purpose");
    expect((await eventsOf(ana.orgId)).length).toBe(before + 1);
  });

  it("fires sales.threshold_reached once a month, when the target is crossed", async () => {
    await owner()`UPDATE public.company_settings SET monthly_sales_target = 1 WHERE org_id = ${ana.orgId}`;
    try {
      for (const day of ["2023-03-05", "2023-03-06"]) {
        await runFor(ana.orgId)((tx) => createOrder(tx, ana.orgId, "sara.malik@example.com", [{ product: "Desk lamp", quantity: 1 }], day));
      }
      const thresholds = (await eventsOf(ana.orgId)).filter((event) => event.occurrence.name === "sales.threshold_reached");
      expect(thresholds.map((event) => event.occurrence.eventId)).toEqual(["sales.threshold_reached:2023-03:1"]);
      expect(thresholds[0]?.occurrence.data).toMatchObject({ month: "2023-03", threshold: 1 });
    } finally {
      await owner()`UPDATE public.company_settings SET monthly_sales_target = NULL WHERE org_id = ${ana.orgId}`;
    }
  });

  it("create_order through /mcp writes the event too", async () => {
    const before = (await eventsOf(ana.orgId)).length;
    const reply = await readReply(
      await exports.default.fetch(toolCall(nextId++, "create_order", { customer_email: "sara.malik@example.com", lines: [{ product: "Desk lamp", quantity: 1 }] }, ana.token)),
    );
    expect(reply.result?.isError).not.toBe(true);
    expect((await eventsOf(ana.orgId)).length).toBe(before + 1);
  });
});

describe.skipIf(!hasDatabase)("the monthly sales target setting", { timeout: 90_000 }, () => {
  it("is set and cleared with update_company_settings", async () => {
    const set = await readReply(await exports.default.fetch(toolCall(nextId++, "update_company_settings", { monthly_sales_target: 250000 }, ana.token)));
    expect(set.result?.isError).not.toBe(true);
    expect((set.result?.structuredContent as { monthlySalesTarget: number | null }).monthlySalesTarget).toBe(250000);
    const cleared = await readReply(await exports.default.fetch(toolCall(nextId++, "update_company_settings", { monthly_sales_target: null }, ana.token)));
    expect((cleared.result?.structuredContent as { monthlySalesTarget: number | null }).monthlySalesTarget).toBeNull();
  });
});

describe.skipIf(!hasDatabase)("events/poll and events/subscribe, through /mcp", { timeout: 90_000 }, () => {
  it("lists the two event types", async () => {
    const reply = await rpc(ana, "events/list", {});
    expect((reply.result?.events as { name: string }[]).map((event) => event.name).sort()).toEqual(["order.created", "sales.threshold_reached"]);
  });

  it("polls only the caller's company, and a foreign cursor reads nothing", async () => {
    // Ben's order is the only one dated 2023-02-01. (Order numbers count per
    // company, so Ben's SO-… can equal one of Ana's: an event id is unique
    // within its company's stream, which is all one connection ever sees.)
    await runFor(ben.orgId)((tx) => createOrder(tx, ben.orgId, "sara.malik@example.com", [{ product: "Desk lamp", quantity: 1 }], "2023-02-01"));
    const anaCount = (await eventsOf(ana.orgId)).filter((event) => event.occurrence.name === "order.created").length;

    const reply = await rpc(ana, "events/poll", { name: "order.created", cursor: "0", maxEvents: 100 });
    const seen = reply.result?.events as { data: { order_date: string } }[];
    expect(seen.length).toBe(anaCount);
    expect(seen.some((event) => event.data.order_date === "2023-02-01")).toBe(false);

    // And Ben sees his own.
    const benReply = await rpc(ben, "events/poll", { name: "order.created", cursor: "0", maxEvents: 100 });
    expect((benReply.result?.events as { data: { order_date: string } }[]).map((event) => event.data.order_date)).toContain("2023-02-01");

    // A cursor far beyond Ana's events is not a way into anyone else's.
    const far = await rpc(ana, "events/poll", { name: "order.created", cursor: "999999" });
    expect(far.result).toMatchObject({ events: [], truncated: true });
  });

  it("list_recent_events: the latest events with next steps, then only newer ones", async () => {
    await runFor(ana.orgId)((tx) => createOrder(tx, ana.orgId, "sara.malik@example.com", [{ product: "Desk lamp", quantity: 1 }], "2023-01-19"));
    const first = await readReply(await exports.default.fetch(toolCall(nextId++, "list_recent_events", { limit: 5 }, ana.token)));
    const page = first.result?.structuredContent as { events: { name: string; next_steps: { kind: string; tool: string }[] }[]; cursor: string };
    expect(page.events.length).toBeGreaterThan(0);
    expect(page.events.length).toBeLessThanOrEqual(5);
    expect(page.events.every((event) => event.next_steps.length > 0)).toBe(true);
    // The text carries the cursor too, for clients that show only text.
    expect((first.result?.content as { text: string }[])[0]?.text).toContain(`since_cursor: "${page.cursor}"`);

    const none = await readReply(await exports.default.fetch(toolCall(nextId++, "list_recent_events", { since_cursor: page.cursor }, ana.token)));
    expect(none.result?.structuredContent).toMatchObject({ events: [], reset: false });

    await runFor(ana.orgId)((tx) => createOrder(tx, ana.orgId, "sara.malik@example.com", [{ product: "Desk lamp", quantity: 1 }], "2023-01-20"));
    const newer = await readReply(
      await exports.default.fetch(toolCall(nextId++, "list_recent_events", { since_cursor: page.cursor, name: "order.created" }, ana.token)),
    );
    const events = (newer.result?.structuredContent as { events: { data: { order_date: string } }[] }).events;
    expect(events.map((event) => event.data.order_date)).toEqual(["2023-01-20"]);
  });

  it("refuses a callback URL that points inside, before sending anything", async () => {
    const reply = await rpc(ana, "events/subscribe", {
      name: "order.created",
      delivery: { mode: "webhook", url: "https://169.254.169.254/latest", secret: SECRET },
    });
    expect(reply.error?.code).toBe(-32602);
  });

  it("refuses push delivery", async () => {
    const reply = await rpc(ana, "events/subscribe", {
      name: "order.created",
      delivery: { mode: "push", url: "https://hooks.example.com/x", secret: SECRET },
    });
    expect(reply.error?.code).toBe(-32026);
  });
});

describe.skipIf(!hasDatabase)("webhook delivery", { timeout: 90_000 }, () => {
  it("delivers only to the event's own company, and ignores a duplicate delivery", async () => {
    const url = "https://hooks.example.com/stockroom";
    const refreshBefore = Date.now() + 60 * 60 * 1000;
    // Both admins subscribe to order.created with the same URL.
    for (const who of [ana, ben]) {
      const saved = await userStateFor(env.USER_STATE, who).upsertWebhook({
        id: `sub-${who.userId}`,
        name: "order.created",
        arguments: "{}",
        url,
        secret: SECRET,
        refreshBefore,
      });
      expect(saved.ok).toBe(true);
    }

    await runFor(ana.orgId)((tx) => createOrder(tx, ana.orgId, "sara.malik@example.com", [{ product: "Desk lamp", quantity: 2 }], "2023-04-02"));
    const claimed = await runFor(ana.orgId)((tx) => claimUndelivered(tx, ana.orgId, 100));
    expect(claimed.length).toBeGreaterThan(0);

    const { net, posts } = fakeNetwork();
    const first = await deliverEvents(env, ana.orgId, claimed, net);
    expect(first.failed).toEqual([]);
    expect(first.sent).toBe(claimed.filter((event) => event.occurrence.name === "order.created").length);
    // Every request went to Ana's subscription; none to Ben's.
    expect(posts.every((post) => post.headers.get("x-mcp-subscription-id") === `sub-${ana.userId}`)).toBe(true);

    // The queue delivers the same message again: nothing more is sent.
    const again = await deliverEvents(env, ana.orgId, claimed, net);
    expect(again.sent).toBe(0);
    expect(again.duplicates).toBe(first.sent);
    expect(posts.length).toBe(first.sent);
    await runFor(ana.orgId)((tx) => markPublished(tx, ana.orgId, first.finished));
  });

  // Step 16, authority at run time: a member removed AFTER the delivery
  // listed the company's members, right before their own webhook would be
  // sent, gets nothing; the members still there get theirs.
  it("skips a member removed in the middle of a delivery", async () => {
    const cara = await connectUser("Events Cara");
    await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'member', ?4)`)
      .bind(crypto.randomUUID(), ana.orgId, cara.userId, new Date(Date.now() - 60_000).toISOString())
      .run();
    const url = "https://hooks.example.com/cara";
    const saved = await userStateFor(env.USER_STATE, { orgId: ana.orgId, userId: cara.userId }).upsertWebhook({
      id: `sub-${cara.userId}`,
      name: "order.created",
      arguments: "{}",
      url,
      secret: SECRET,
      refreshBefore: Date.now() + 60 * 60 * 1000,
    });
    expect(saved.ok).toBe(true);

    await runFor(ana.orgId)((tx) => createOrder(tx, ana.orgId, "sara.malik@example.com", [{ product: "Desk lamp", quantity: 1 }], "2023-04-04"));
    const claimed = await runFor(ana.orgId)((tx) => claimUndelivered(tx, ana.orgId, 100));
    const { net, posts } = fakeNetwork();
    const removeCara = envChangingMembership(
      (_lookup, userId) => userId === cara.userId,
      () => env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(cara.userId, ana.orgId).run(),
    );
    const report = await deliverEvents(removeCara, ana.orgId, claimed, net);
    expect(posts.some((post) => post.url === url)).toBe(false); // nothing for Cara
    expect(posts.some((post) => post.headers.get("x-mcp-subscription-id") === `sub-${ana.userId}`)).toBe(true); // Ana still gets hers
    expect(report.failed).toEqual([]);
    await runFor(ana.orgId)((tx) => markPublished(tx, ana.orgId, report.finished));
  });

  // The hourly sweep runs with no person behind it, as its own service
  // identity, with the least scope: a READ ONLY transaction, where Postgres
  // refuses any write.
  it("the sweep's database access is read-only", async () => {
    const readOnly = tenantDatabase(env, { orgId: ana.orgId, ...shared }, { readOnly: true });
    await expect(
      readOnly((tx) => tx`UPDATE public.company_settings SET sales_threshold = 1 WHERE org_id = ${ana.orgId}`),
    ).rejects.toThrow(/read-only transaction/);
    const report = await sweepOutbox(env);
    expect(report.checked).toBeGreaterThan(0);
  });

  it("keeps an event for a retry when the receiver is down", async () => {
    await runFor(ana.orgId)((tx) => createOrder(tx, ana.orgId, "sara.malik@example.com", [{ product: "Desk lamp", quantity: 1 }], "2023-04-03"));
    const claimed = await runFor(ana.orgId)((tx) => claimUndelivered(tx, ana.orgId, 100));
    const { net } = fakeNetwork({}, 503);
    const report = await deliverEvents(env, ana.orgId, claimed, net);
    expect(report.failed.length).toBeGreaterThan(0);
    expect(report.sent).toBe(0);
  });
});
