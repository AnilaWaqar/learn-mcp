// Billing can't be tricked (step 20, prompt 5, BILLING.md). These must pass
// before the step is done:
//   1. a member who isn't an owner or admin can't upgrade the company;
//   2. a webhook for a Checkout session recorded against company A can't
//      change company B's plan, even when its metadata names B;
//   3. the same event delivered twice changes the plan once;
//   4. an older event arriving after a newer one doesn't undo it;
//   5. twenty tool calls at once can't go past the usage limit;
//   6. a cancellation while a report or import is queued stops the work at
//      its next run-time check.
// Stripe's API is stood in for (no network, no real key); the webhooks are
// signed with the test's own secret, exactly as Stripe signs them.
import { createExecutionContext, createMessageBatch, getQueueResult, introspectWorkflowInstance } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { IMPORT_QUEUE, recordImport, type ImportMessage } from "../src/imports";
import { recordReport, findReport, type ReportParams } from "../src/reports";
import { signStripePayload, verifyStripeSignature } from "../src/stripe";
import { readUpgradeToken, upgradeLink } from "../src/billing-link";
import { tenantDatabase } from "../src/tenant-db";
import { upsellHiddenFor } from "../src/server";
import { companyUsageFor } from "../src/user-state";
import { connectUser, reconnectUser, type ConnectedUser } from "./auth";
import { readReply, toolCall, type JsonRpcResponse } from "./mcp";
import { hasDatabase, owner } from "./owner";

let nextId = 20_000_000;
const SECRET = env.STRIPE_WEBHOOK_SECRET!;

async function call(user: ConnectedUser, tool: string, args: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}
const textOf = (reply: JsonRpcResponse) => (reply.result?.content as { text: string }[] | undefined)?.map((c) => c.text).join("\n") ?? JSON.stringify(reply.error);

const rand = () => crypto.randomUUID().replaceAll("-", "").slice(0, 20);
const nowSeconds = () => Math.floor(Date.now() / 1000);

// Stands in for Stripe's API: every Checkout session it's asked for gets a
// fresh test id, and the requests are kept so a test can see what was sent.
function fakeStripe() {
  const sent: { url: string; body: string }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== "https://api.stripe.com/v1/checkout/sessions") return new Response("not here", { status: 404 });
    sent.push({ url: request.url, body: await request.text() });
    const id = `cs_test_${rand()}`;
    return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
  });
  return sent;
}

// Signs and delivers one event to the webhook, as Stripe would.
async function webhook(event: Record<string, unknown>, { sign = true, secret = SECRET } = {}) {
  const raw = JSON.stringify(event);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (sign) headers["Stripe-Signature"] = await signStripePayload(secret, raw);
  const response = await exports.default.fetch(new Request("http://localhost/billing/webhook", { method: "POST", headers, body: raw }));
  return { status: response.status, text: await response.text() };
}

// `orgId` is the company the server put on the session (client_reference_id),
// as Stripe sends it back.
const checkoutCompleted = (sessionId: string, orgId: string, extra: Record<string, unknown> = {}, created = nowSeconds()) => ({
  id: `evt_${rand()}`,
  type: "checkout.session.completed",
  created,
  data: {
    object: {
      id: sessionId,
      mode: "subscription",
      payment_status: "paid",
      status: "complete",
      customer: `cus_${rand()}`,
      subscription: `sub_${rand()}`,
      client_reference_id: orgId,
      ...extra,
    },
  },
});

// `orgId` is the company the server put on the subscription (metadata.org_id).
const subscriptionEvent = (type: string, subscriptionId: string, orgId: string, status: string, price: string, created: number) => ({
  id: `evt_${rand()}`,
  type,
  created,
  data: { object: { id: subscriptionId, metadata: { org_id: orgId }, status, customer: null, items: { data: [{ price: { id: price } }] } } },
});

const planOf = async (user: ConnectedUser) => (await call(user, "get_my_plan")).result?.structuredContent as { plan: string; usage: { meter: string; used: number; limit: number }[] };

// The URL-elicitation upgrade, done the way a client without URL elicitation
// sees it (the link fallback), so the test gets the session id back.
async function upgrade(user: ConnectedUser, plan: "pro" | "team"): Promise<string> {
  const reply = await call(user, "upgrade_plan", { plan });
  expect(reply.result?.isError, textOf(reply)).toBeFalsy();
  const url = (reply.result?.structuredContent as { checkout_url: string }).checkout_url;
  const id = url.split("/").at(-1)!;
  expect(id).toMatch(/^cs_test_/);
  return id;
}

afterEach(() => vi.restoreAllMocks());

// ---------------------------------------------------------------------------
// Offline: no database needed

describe("Stripe's webhook signature", () => {
  const body = '{"id":"evt_1"}';
  it("accepts Stripe's own signature on the raw body", async () => {
    expect(await verifyStripeSignature(env, body, await signStripePayload(SECRET, body))).toEqual({ ok: true });
  });
  it("refuses a changed body, another secret, an old timestamp and a missing header", async () => {
    const header = await signStripePayload(SECRET, body);
    expect(await verifyStripeSignature(env, body.replace("1", "2"), header)).toEqual({ ok: false, reason: "mismatch" });
    expect(await verifyStripeSignature(env, body, await signStripePayload("whsec_someone_else", body))).toEqual({ ok: false, reason: "mismatch" });
    expect(await verifyStripeSignature(env, body, await signStripePayload(SECRET, body, nowSeconds() - 600))).toEqual({ ok: false, reason: "too_old" });
    expect(await verifyStripeSignature(env, body, null)).toEqual({ ok: false, reason: "malformed" });
  });
  it("answers 400 to an unsigned or wrongly signed webhook, before reading it", async () => {
    expect((await webhook(checkoutCompleted("cs_test_x", "org_x"), { sign: false })).status).toBe(400);
    expect((await webhook(checkoutCompleted("cs_test_x", "org_x"), { secret: "whsec_forged" })).status).toBe(400);
  });
});

describe("the upgrade link", () => {
  it("is sealed: a changed company, person or plan is refused, and it expires", async () => {
    const link = await upgradeLink(env, "http://localhost", { orgId: "org_a", userId: "user_a" }, "pro");
    const token = new URL(link).searchParams.get("t")!;
    expect(await readUpgradeToken(env, token)).toMatchObject({ o: "org_a", u: "user_a", p: "pro" });
    const [body, sig] = token.split(".");
    const forged = btoa(JSON.stringify({ o: "org_b", u: "user_a", p: "team", e: nowSeconds() + 999 })).replaceAll("=", "");
    expect(await readUpgradeToken(env, `${forged}.${sig}`)).toBeNull();
    expect(await readUpgradeToken(env, `${body}.${sig}x`)).toBeNull();
    expect(await readUpgradeToken(env, token, Date.now() + 25 * 60 * 60 * 1000)).toBeNull();
  });
});

describe("a ChatGPT directory listing (UPGRADE_LINKS_HIDDEN_FOR)", () => {
  it("matches only the listed OAuth client IDs", () => {
    expect(upsellHiddenFor("https://chatgpt.com/cimd.json, other", "https://chatgpt.com/cimd.json")).toBe(true);
    expect(upsellHiddenFor("https://chatgpt.com/cimd.json", "https://claude.ai/oauth/claude-client")).toBe(false);
    expect(upsellHiddenFor("", "anything")).toBe(false);
  });
});

describe("the pages a listing links to", () => {
  it.each(["/privacy", "/terms", "/plans"])("serves %s, and /plans has no checkout or upgrade link", async (path) => {
    const response = await exports.default.fetch(new Request(`http://localhost${path}`));
    expect(response.status).toBe(200);
    const html = await response.text();
    if (path === "/plans") expect(html).not.toMatch(/checkout|billing\/upgrade|\$\d/i);
    if (path === "/privacy") expect(html).toMatch(/retention|How long we keep it/i);
  });
});

describe("5. the usage limit under load", () => {
  it("lets exactly the calls that fit through when twenty arrive at once, and counts nothing it refused", async () => {
    const pia = await connectUser("Billing Pia", { plan: "free" });
    const usage = companyUsageFor(env.COMPANY_USAGE, pia);
    // 995 of the Free plan's 1,000 calls used: room for exactly 5.
    expect((await usage.consume("calls", 995)).ok).toBe(true);
    // view_draft needs no database, so all twenty really are handled at once.
    const replies = await Promise.all(Array.from({ length: 20 }, () => call(pia, "view_draft")));
    const allowed = replies.filter((reply) => !reply.result?.isError);
    const refused = replies.filter((reply) => reply.result?.isError);
    expect(allowed).toHaveLength(5);
    expect(refused).toHaveLength(15);
    for (const reply of refused) {
      expect(textOf(reply)).toMatch(/Plan limit reached: your company's Free plan includes 1,000 tool calls a month, 1,000 are used/);
      expect(textOf(reply)).toMatch(/resets on 1 \w+ \d{4} \(UTC\)/);
      // An admin gets the upgrade link that opens outside the chat.
      expect(textOf(reply)).toContain("http://localhost/billing/upgrade?t=");
    }
    const after = await usage.snapshot();
    expect(after.ok && after.usage.used.calls).toBe(1000);
  });

  it("still answers get_my_plan over the limit, and one company's usage never counts against another's", async () => {
    const [full, other] = await Promise.all([connectUser("Billing Full", { plan: "free" }), connectUser("Billing Other", { plan: "free" })]);
    await companyUsageFor(env.COMPANY_USAGE, full).consume("calls", 1000);
    expect((await call(full, "view_draft")).result?.isError).toBe(true);
    // get_my_plan doesn't count and still works (its Neon read may be skipped offline).
    const mine = (await call(full, "get_my_plan")).result?.structuredContent as { usage: { meter: string; used: number }[] };
    expect(mine.usage.find((row) => row.meter === "calls")?.used).toBe(1000);
    // The other company is untouched.
    expect((await call(other, "view_draft")).result?.isError).toBeFalsy();
    const theirs = await companyUsageFor(env.COMPANY_USAGE, other).snapshot();
    expect(theirs.ok && theirs.usage.used.calls).toBe(1);
  });

});

describe("1. upgrading needs an owner or admin", () => {
  it("refuses upgrade_plan for a member before anything reaches Stripe", async () => {
    const sent = fakeStripe();
    const admin = await connectUser("Billing Admin Ada", { plan: "free" });
    const moEmail = `mo-${rand()}@example.com`;
    const mo = await connectUser("Billing Member Mo", { email: moEmail });
    await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'member', ?4)`)
      .bind(crypto.randomUUID(), admin.orgId, mo.userId, new Date().toISOString())
      .run();
    // Mo connects again, choosing the admin's company: his token is for it.
    const moHere = await reconnectUser(moEmail, admin.orgId);
    const reply = await call(moHere, "upgrade_plan", { plan: "pro" });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("Only an owner or admin");
    expect(sent).toEqual([]);
    // The member's get_my_plan has no upgrade links, and their limit message says to ask an admin.
    const view = (await call(moHere, "get_my_plan")).result?.structuredContent as { is_admin: boolean; upgrades: { link: string | null }[] };
    expect(view.is_admin).toBe(false);
    expect(view.upgrades.every((up) => up.link === null)).toBe(true);
    // And a link made for the member (as if one leaked) is refused when opened.
    const link = await upgradeLink(env, "http://localhost", { orgId: admin.orgId, userId: mo.userId }, "pro");
    const opened = await exports.default.fetch(new Request(link));
    expect(opened.status).toBe(403);
    expect(sent).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// With the database: the webhook changes plans in Neon

describe.skipIf(!hasDatabase)("the Stripe webhook, against Neon", { timeout: 90_000 }, () => {
  let ann: ConnectedUser; // company A
  let ben: ConnectedUser; // company B
  beforeAll(async () => {
    [ann, ben] = await Promise.all([connectUser("Billing Ann", { plan: "free" }), connectUser("Billing Ben", { plan: "free" })]);
  });
  afterAll(async () => {
    if (!hasDatabase) return;
    await owner().begin(async (tx) => {
      for (const company of [ann, ben]) {
        for (const table of ["billing_events", "billing_checkouts", "company_plans", "imports", "sales_reports"]) {
          await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [company.orgId]);
        }
      }
    });
  });

  it("an admin's upgrade creates the session on the server, records it for the company, and sends no company id Stripe could use", async () => {
    const sent = fakeStripe();
    const sessionId = await upgrade(ann, "pro");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain("line_items%5B0%5D%5Bprice%5D=price_testPro");
    const [row] = await owner()`SELECT org_id, plan, created_by FROM public.billing_checkouts WHERE session_id = ${sessionId}`;
    expect(row).toEqual({ org_id: ann.orgId, plan: "pro", created_by: ann.userId });
    // Opening the checkout page changes nothing: still Free.
    expect((await planOf(ann)).plan).toBe("free");
  });

  it("2. a session recorded for A changes only A's plan, even when its metadata names B", async () => {
    fakeStripe();
    const sessionId = await upgrade(ann, "pro");
    // The event names Ben's company everywhere a client could put it.
    const reply = await webhook(checkoutCompleted(sessionId, ben.orgId, { metadata: { org_id: ben.orgId } }));
    expect(reply).toEqual({ status: 200, text: "OK: applied." });
    expect((await planOf(ann)).plan).toBe("pro");
    expect((await planOf(ben)).plan).toBe("free");
    const [benRow] = await owner()`SELECT count(*)::int AS n FROM public.company_plans WHERE org_id = ${ben.orgId}`;
    expect(benRow?.n).toBe(0);
    // A session nobody recorded (made outside this server) changes no one.
    const stray = await webhook(checkoutCompleted(`cs_test_${rand()}`, ben.orgId, { metadata: { org_id: ben.orgId } }));
    expect(stray.status).toBe(200);
    expect(stray.text).toContain("Ignored");
    expect((await planOf(ben)).plan).toBe("free");
  });

  it("3. the same event delivered twice (even at once) changes the plan once", async () => {
    fakeStripe();
    const sessionId = await upgrade(ben, "team");
    const event = checkoutCompleted(sessionId, ben.orgId);
    const replies = await Promise.all([webhook(event), webhook(event)]);
    expect(replies.map((r) => r.text).sort()).toEqual(["OK: applied.", "OK: duplicate."]);
    expect((await webhook(event)).text).toBe("OK: duplicate.");
    const [count] = await owner()`SELECT count(*)::int AS n FROM public.billing_events WHERE event_id = ${event.id}`;
    expect(count?.n).toBe(1);
    expect((await planOf(ben)).plan).toBe("team");
  });

  it("4. an older event arriving after a newer one doesn't undo it", async () => {
    const [plan] = await owner()`SELECT stripe_subscription_id, plan_event_created FROM public.company_plans WHERE org_id = ${ben.orgId}`;
    const sub = plan!.stripe_subscription_id as string;
    const t = Number(plan!.plan_event_created) + 100;
    // Newer: the subscription is cancelled at t+50.
    expect((await webhook(subscriptionEvent("customer.subscription.deleted", sub, ben.orgId, "canceled", "price_testTeam", t + 50))).text).toBe("OK: applied.");
    expect((await planOf(ben)).plan).toBe("free");
    // Older (t): an "active Team" update that Stripe sent first but arrived last.
    expect((await webhook(subscriptionEvent("customer.subscription.updated", sub, ben.orgId, "active", "price_testTeam", t))).text).toBe("OK: ignored_older.");
    expect((await planOf(ben)).plan).toBe("free");
    // A genuinely newer change still applies (a resubscribe at t+60).
    // A subscription nobody recorded changes no one, whatever company it names.
    expect((await webhook(subscriptionEvent("customer.subscription.deleted", `sub_${rand()}`, ben.orgId, "canceled", "price_testPro", t + 55))).text).toContain("Ignored");
    expect((await webhook(subscriptionEvent("customer.subscription.updated", sub, ben.orgId, "active", "price_testPro", t + 60))).text).toBe("OK: applied.");
    expect((await planOf(ben)).plan).toBe("pro");
  });

  it("6. a cancellation while a report and an import are queued stops both at their next run-time check", async () => {
    // Ann is on Pro (test 2). Her report and import are queued on Pro...
    const runner = tenantDatabase(env, { orgId: ann.orgId, tier: "shared", databaseBinding: "HYPERDRIVE" });
    const envelope = { orgId: ann.orgId, userId: ann.userId, requestId: crypto.randomUUID() };
    const reportId = crypto.randomUUID();
    await runner((tx) => recordReport(tx, envelope, reportId, 2025));
    const importId = crypto.randomUUID();
    await runner((tx) => recordImport(tx, ann.orgId, envelope, importId, 1));

    // ...then the subscription is cancelled in Stripe before either runs.
    const [plan] = await owner()`SELECT stripe_subscription_id, plan_event_created FROM public.company_plans WHERE org_id = ${ann.orgId}`;
    const cancel = subscriptionEvent("customer.subscription.deleted", plan!.stripe_subscription_id as string, ann.orgId, "canceled", "price_testPro", Number(plan!.plan_event_created) + 10);
    expect((await webhook(cancel)).text).toBe("OK: applied.");

    // The report's run refuses at its first check, and records why.
    const params: ReportParams = { envelope, reportId, year: 2025, plan: "pro" };
    await using instance = await introspectWorkflowInstance(env.GENERATE_SALES_REPORT, reportId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
    });
    await env.GENERATE_SALES_REPORT.create({ id: reportId, params });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ reportId, status: "refused" });
    const report = await runner((tx) => findReport(tx, ann.orgId, reportId));
    expect(report?.refusedReason).toContain("plan changed from Pro to Free while it was queued");

    // The import's next message is refused, and no order is written.
    const message: ImportMessage = {
      envelope,
      importId,
      plan: "pro",
      rows: [{ row: 1, columns: 4, customer_email: "sara.malik@example.com", product: "Desk lamp", quantity: "1", order_date: "2024-03-03" }],
    };
    const batch = createMessageBatch(IMPORT_QUEUE, [{ id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body: message }]);
    const ctx = createExecutionContext();
    await worker.queue(batch as MessageBatch<unknown>, env);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks).toHaveLength(1);
    const [imp] = await owner()`SELECT status, refused_reason FROM public.imports WHERE org_id = ${ann.orgId} AND import_id = ${importId}`;
    expect(imp).toMatchObject({ status: "refused" });
    expect(imp?.refused_reason).toContain("plan changed from Pro to Free");
    const [orders] = await owner()`SELECT count(*)::int AS n FROM public.orders WHERE org_id = ${ann.orgId}`;
    expect(orders?.n).toBe(0);
  });

  it("a large share of the plan asks first: a one-year report on Free states it uses 12 of 12 report-months", async () => {
    const cy = await connectUser("Billing Cy", { plan: "free" });
    const reply = await call(cy, "start_sales_report", { year: 2025 });
    // The test client declares no elicitation: the two-call fallback.
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("uses 12 of your company's 12 report-months this month on the Free plan (100%)");
    expect((reply.result?.structuredContent as { confirmation_token?: string }).confirmation_token).toBeTruthy();
    // Nothing was spent yet.
    const snap = await companyUsageFor(env.COMPANY_USAGE, cy).snapshot();
    expect(snap.ok && snap.usage.used.report_months).toBe(0);
  });
});
