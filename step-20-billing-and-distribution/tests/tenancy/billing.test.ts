import { env, exports } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NOT_YOUR_COMPANY } from "../../src/company-usage";
import { signStripePayload } from "../../src/stripe";
import { tenantObjectName } from "../../src/tenant";
import { companyUsageFor } from "../../src/user-state";
import { readReply, toolCall, type JsonRpcResponse } from "../../test/mcp";
import { dedicatedOwner, owner } from "../../test/owner";
import { canRun, createCompanies, removeCompanies, type Companies } from "./fixture";

// Plans and usage across companies (step 20, BILLING.md). Plans and usage are
// counted per company:
//
//   - each company has its own usage object, org:<orgId>, so one company's
//     calls never count against another's and one company's plan never
//     reaches another;
//   - a Stripe webhook for a dedicated-tier company changes that company's
//     plan in its own database, and nothing in the shared one.
//
// The first block needs no database; the second uses the two fixture
// companies (Alice shared, Bob dedicated).

describe("company usage objects across companies", () => {
  const tag = crypto.randomUUID();
  const ACME = { orgId: `org_acme_${tag}` };
  const BOLT = { orgId: `org_bolt_${tag}` };

  it("gives each company its own object, named from the company alone", () => {
    expect(tenantObjectName(ACME, "company")).toBe(`org:${ACME.orgId}`);
    const acme = env.COMPANY_USAGE.idFromName(tenantObjectName(ACME, "company"));
    const bolt = env.COMPANY_USAGE.idFromName(tenantObjectName(BOLT, "company"));
    expect(acme.equals(bolt)).toBe(false);
  });

  it("counts one company's calls only against that company", async () => {
    const acme = companyUsageFor(env.COMPANY_USAGE, ACME);
    const bolt = companyUsageFor(env.COMPANY_USAGE, BOLT);
    for (let i = 0; i < 7; i++) expect((await acme.consume("calls", 1)).ok).toBe(true);
    const acmeNow = await acme.snapshot();
    const boltNow = await bolt.snapshot();
    expect(acmeNow.ok && acmeNow.usage.used.calls).toBe(7);
    expect(boltNow.ok && boltNow.usage.used.calls).toBe(0);
  });

  it("keeps one company's plan out of the other's", async () => {
    await companyUsageFor(env.COMPANY_USAGE, ACME).setPlan("team", Math.floor(Date.now() / 1000));
    const acme = await companyUsageFor(env.COMPANY_USAGE, ACME).snapshot();
    const bolt = await companyUsageFor(env.COMPANY_USAGE, BOLT).snapshot();
    expect(acme.ok && acme.usage.plan).toBe("team");
    expect(bolt.ok && bolt.usage.plan).toBe("free");
  });

  it("refuses a caller from another company even with the right object", async () => {
    await companyUsageFor(env.COMPANY_USAGE, ACME).snapshot();
    const acmeStub = env.COMPANY_USAGE.getByName(tenantObjectName(ACME, "company"));
    expect(await acmeStub.snapshot(BOLT.orgId)).toEqual(NOT_YOUR_COMPANY);
    expect(await acmeStub.consume(BOLT.orgId, "calls", 1)).toEqual(NOT_YOUR_COMPANY);
    expect(await acmeStub.setPlan(BOLT.orgId, "free", Math.floor(Date.now() / 1000) + 60)).toEqual(NOT_YOUR_COMPANY);
    // ACME's plan is untouched by the refused call.
    const acme = await companyUsageFor(env.COMPANY_USAGE, ACME).snapshot();
    expect(acme.ok && acme.usage.plan).toBe("team");
  });
});

let companies: Companies;
let nextId = 20_500_000;
const rand = () => crypto.randomUUID().replaceAll("-", "").slice(0, 20);

async function call(user: Companies["alice"], tool: string, args: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}
const planOf = async (user: Companies["alice"]) => ((await call(user, "get_my_plan")).result?.structuredContent as { plan: string }).plan;

// Stands in for Stripe's Checkout API (no network, no real key).
function fakeStripe() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== "https://api.stripe.com/v1/checkout/sessions") return new Response("not here", { status: 404 });
    const id = `cs_test_${rand()}`;
    return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
  });
}

async function webhook(event: Record<string, unknown>) {
  const raw = JSON.stringify(event);
  const signature = await signStripePayload(env.STRIPE_WEBHOOK_SECRET!, raw);
  const response = await exports.default.fetch(
    new Request("http://localhost/billing/webhook", { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": signature }, body: raw }),
  );
  return response.text();
}

beforeAll(async () => {
  if (!canRun) return;
  companies = await createCompanies();
}, 180_000);

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  if (!canRun) return;
  for (const [sql, orgId] of [
    [owner(), companies.alice.orgId],
    [dedicatedOwner(), companies.bob.orgId],
  ] as const) {
    try {
      await sql.begin(async (tx) => {
        for (const table of ["billing_events", "billing_checkouts", "company_plans"]) {
          await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [orgId]);
        }
      });
    } finally {
      await sql.end();
    }
  }
  await removeCompanies(companies);
}, 120_000);

describe.skipIf(!canRun)("plans across a shared and a dedicated company", { timeout: 120_000 }, () => {
  it("a dedicated company's upgrade lands in its own database and changes no one else", async () => {
    const { alice, bob } = companies;
    // The test sign-in puts every company on Team; both start this test on
    // Free, as new companies would, so there is something to upgrade to and a
    // plan of Alice's that must not change. (A plan copy only gives way to a
    // newer one, hence the times: start at now+1, Stripe's event at now+5.)
    const start = Math.floor(Date.now() / 1000) + 1;
    await companyUsageFor(env.COMPANY_USAGE, bob).setPlan("free", start);
    await companyUsageFor(env.COMPANY_USAGE, alice).setPlan("free", start);
    fakeStripe();
    const reply = await call(bob, "upgrade_plan", { plan: "team" });
    const url = (reply.result?.structuredContent as { checkout_url: string }).checkout_url;
    const sessionId = url.split("/").at(-1)!;

    // The session is recorded in Bob's own database, not the shared one.
    const dedicated = dedicatedOwner();
    const shared = owner();
    try {
      expect(await dedicated`SELECT org_id FROM public.billing_checkouts WHERE session_id = ${sessionId}`).toEqual([{ org_id: bob.orgId }]);
      expect(await shared`SELECT org_id FROM public.billing_checkouts WHERE session_id = ${sessionId}`).toEqual([]);

      // Stripe confirms it; the event names Alice's company everywhere a
      // client could put it, which the webhook never reads.
      const text = await webhook({
        id: `evt_${rand()}`,
        type: "checkout.session.completed",
        created: start + 4,
        data: {
          object: {
            id: sessionId,
            mode: "subscription",
            payment_status: "paid",
            status: "complete",
            customer: `cus_${rand()}`,
            subscription: `sub_${rand()}`,
            client_reference_id: alice.orgId,
            metadata: { org_id: alice.orgId },
          },
        },
      });
      expect(text).toBe("OK: applied.");

      expect(await dedicated`SELECT plan FROM public.company_plans WHERE org_id = ${bob.orgId}`).toEqual([{ plan: "team" }]);
      expect(await shared`SELECT count(*)::int AS n FROM public.company_plans WHERE org_id = ${alice.orgId}`).toEqual([{ n: 0 }]);
    } finally {
      await dedicated.end();
      await shared.end();
    }
    expect(await planOf(bob)).toBe("team");
    expect(await planOf(alice)).toBe("free");
  });

  it("shows each company only its own plan and usage", async () => {
    const { alice, bob } = companies;
    const aliceView = (await call(alice, "get_my_plan")).result;
    const bobView = (await call(bob, "get_my_plan")).result;
    expect(JSON.stringify(aliceView)).not.toContain(bob.orgId);
    expect(JSON.stringify(bobView)).not.toContain(alice.orgId);
    // Bob's many calls in this suite never show up in Alice's count.
    for (let i = 0; i < 5; i++) await call(bob, "get_sales_summary", {});
    const before = await companyUsageFor(env.COMPANY_USAGE, alice).snapshot();
    for (let i = 0; i < 5; i++) await call(bob, "get_sales_summary", {});
    const after = await companyUsageFor(env.COMPANY_USAGE, alice).snapshot();
    expect(before.ok && after.ok && after.usage.used.calls).toBe(before.ok ? before.usage.used.calls : -1);
  });
});
