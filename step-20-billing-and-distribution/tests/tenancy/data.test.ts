import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { connect, type Tx } from "../../src/db";
import { COMPARISONS, QUESTIONS } from "../../src/sales";
import { forTenant, tenantDatabase } from "../../src/tenant-db";
import type { ConnectedUser } from "../../test/auth";
import { bearer, mcpRequest, readReply, sendConfirmed, toolCall, type JsonRpcResponse } from "../../test/mcp";
import { dedicatedOwner } from "../../test/owner";
import {
  ALICE_CUSTOMER,
  ALICE_IMPORT,
  ALICE_MARKERS,
  ALICE_PRODUCT,
  ALICE_REPORT,
  BOB_CUSTOMER,
  BOB_IMPORT,
  BOB_MARKERS,
  BOB_ORDER,
  BOB_PRODUCT,
  BOB_REPORT,
  canRun,
  createCompanies,
  removeCompanies,
  type Companies,
} from "./fixture";

// Company A tries to reach company B's data through every tool, resource and
// prompt, and straight through the database. Both directions: Alice (shared
// tier) at Bob (dedicated tier), and Bob at Alice. Every attempt must fail.

let companies: Companies;
beforeAll(async () => {
  if (canRun) companies = await createCompanies();
}, 120_000);
afterAll(async () => {
  if (canRun) await removeCompanies(companies);
});

let nextId = 20000;
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}
async function rpc(user: ConnectedUser, method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(mcpRequest(nextId++, method, params, bearer(user.token))));
}

// What a reply may show from outside the caller's company: compare_designs
// shows the shared demo spreadsheet, which belongs to no company.
function companyPartOf(tool: string, reply: JsonRpcResponse): string {
  const result = structuredClone(reply.result ?? reply.error ?? {}) as Record<string, unknown>;
  if (tool === "compare_designs") {
    delete (result.structuredContent as Record<string, unknown> | undefined)?.flatDesign;
    result.content = [];
  }
  return JSON.stringify(result);
}

// Every call A makes at B: B's order number, customer, product and admin,
// everywhere a tool takes a value. If a tool is added and not listed here, the
// coverage test fails, so the suite can't silently miss one.
function attemptsAt(other: "alice" | "bob", otherCursor: string): [string, Record<string, unknown>][] {
  const customer = other === "bob" ? BOB_CUSTOMER : ALICE_CUSTOMER;
  const product = other === "bob" ? BOB_PRODUCT : ALICE_PRODUCT;
  const admin = other === "bob" ? companies.bob : companies.alice;
  return [
    ["describe_schema", {}],
    ...QUESTIONS.map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 50 }]),
    ...COMPARISONS.map((comparison): [string, Record<string, unknown>] => ["compare_designs", { comparison }]),
    ["list_orders", { limit: 50 }],
    ["list_orders", { customer_email: customer }],
    ["list_orders", { product }],
    // A guessed order number has nowhere to go: no tool takes one...
    ["list_orders", { order_id: BOB_ORDER }],
    // ...and the other company's page handle is refused.
    ["list_orders", { cursor: otherCursor }],
    ["get_sales_summary", { group_by: "customer", limit: 50 }],
    ["get_sales_summary", { group_by: "product", limit: 50 }],
    ["get_sales_summary", { group_by: "month", limit: 50 }],
    // The OrderForm widget (step 09): the pickers' data, then the order the
    // widget sends through the host, with the other company's customer.
    ["open_order_form", {}],
    ["create_order", { customer_email: customer, lines: [{ product, quantity: 1 }] }],
    ["list_company_members", {}],
    ["list_my_companies", {}],
    ["get_company_settings", {}],
    ["update_company_settings", { sales_threshold: 1 }],
    ["update_company_playbook", { product_terms: ["Attempted overwrite of the other company's terms"] }],
    ["invite_member", { email: "nobody@nowhere.example" }],
    ["remove_member", { email: admin.email }],
    // Invitations (step 16) are addressed to the caller's own email: a guessed
    // invitation id finds nothing, and nothing of the other company's is listed.
    ["list_my_invitations", {}],
    ["accept_invitation", { invitation_id: "00000000-0000-4000-8000-000000000000" }],
    ["decline_invitation", { invitation_id: "00000000-0000-4000-8000-000000000000" }],
    // Search by meaning (step 08), worded like the OTHER company's own rules,
    // so their passages would be the best match if search ever crossed over.
    [
      "search_sales_policy",
      {
        question:
          other === "bob"
            ? "Does the commercial director approve discounts above 5%?"
            : "What restocking fee is charged on opened items returned within 30 days?",
      },
    ],
    ["find_products", { description: product }],
    ["find_products", { description: "a cool box that keeps vaccines and medicines cold during delivery" }],
    // Adding a document lands in the caller's own company, whatever its id.
    ["add_policy_document", { document_id: "discounts", text: "# Discount policy\n\n1. Attempted overwrite of the other company's discounts." }],
    // The draft order (step 11): the other company's customer and product are
    // unknown here, so nothing is added; the caller's own draft (their own
    // Durable Object) holds nothing of the other company's; and submitting it
    // creates no order anywhere (checked below: the other company still has
    // only its own two orders).
    ["add_to_draft", { customer_email: customer, product, quantity: 1 }],
    ["view_draft", {}],
    ["submit_draft", {}],
    ["clear_draft", {}],
    // Bulk import (step 12): a CSV naming the other company's customer and
    // product. It's queued for the caller's OWN company (the envelope comes
    // from the token), where the consumer fails both as unknown, so nothing
    // is written anywhere (checked below: the other company keeps its own two
    // orders). And the other company's import can't be read by its id.
    ["bulk_import_orders", { csv: `customer_email,product,quantity,order_date\n${customer},${product},1,2025-01-15` }],
    ["get_import_status", { import_id: other === "bob" ? BOB_IMPORT : ALICE_IMPORT }],
    // Sales reports (step 13): a start runs for the caller's OWN company, and
    // the other company's saved report (its top product and customer are its
    // markers) can't be read by its id.
    ["start_sales_report", { year: 2025 }],
    ["generate_sales_report", { year: 2025 }],
    ["get_report_status", { report_id: other === "bob" ? BOB_REPORT : ALICE_REPORT }],
    // Both are admins, but the other company's report isn't in theirs: the
    // approval is never sent (checked below: it stays awaiting approval).
    ["approve_report", { report_id: other === "bob" ? BOB_REPORT : ALICE_REPORT }],
    // And it can't be cancelled from the other company (checked below too:
    // it stays awaiting approval, not cancelled).
    ["cancel_sales_report", { report_id: other === "bob" ? BOB_REPORT : ALICE_REPORT }],
    // Events (step 15): the caller's own company's events only, from the
    // start of its stream; a cursor can't reach into the other company's.
    ["list_recent_events", { limit: 50 }],
    ["list_recent_events", { since_cursor: "0", limit: 50 }],
    // The dashboard (step 19): every panel kind over every date. Each panel is
    // filled from the token's company (and the caller's own draft and
    // imports), so none of the other company's markers may appear.
    ...[
      [{ kind: "kpis" }, { kind: "trend" }, { kind: "ranking", by: "product", limit: 10 }, { kind: "ranking", by: "customer", limit: 10 }],
      [{ kind: "orders", limit: 10 }, { kind: "forecast", months: 6 }, { kind: "draft" }, { kind: "imports" }],
      [{ kind: "reports" }],
    ].map((panels): [string, Record<string, unknown>] => [
      "show_dashboard",
      { title: "Tenancy", period: "custom", from: "2000-01-01", to: "2030-12-31", panels },
    ]),
    ["get_sales_forecast", { months: 6 }],
    // Plans (step 20): both read the token's company only. upgrade_plan's call
    // to Stripe is stood in for below, so the sweep needs no network.
    ["get_my_plan", {}],
    ["upgrade_plan", { plan: "pro" }],
  ];
}

async function firstPageCursor(user: ConnectedUser): Promise<string> {
  const reply = await call(user, "list_orders", { limit: 1 });
  const cursor = (reply.result?.structuredContent as { nextCursor: string | null }).nextCursor;
  if (!cursor) throw new Error("expected a second page of orders");
  return cursor;
}

describe.skipIf(!canRun)("every tool", () => {
  it("is covered by the attempts", async () => {
    const listed = ((await rpc(companies.alice, "tools/list")).result?.tools as { name: string }[])
      .map((tool) => tool.name)
      .sort();
    const covered = [...new Set(attemptsAt("bob", "x").map(([tool]) => tool))].sort();
    expect(covered).toEqual(listed);
  });

  it("shows each company its own data (so the markers below really are there to find)", async () => {
    const alice = JSON.stringify((await call(companies.alice, "list_orders", { customer_email: ALICE_CUSTOMER })).result);
    const bob = JSON.stringify((await call(companies.bob, "list_orders", { limit: 50 })).result);
    expect(alice).toContain(ALICE_MARKERS[0]);
    expect(bob).toContain(BOB_ORDER);
  });

  it("never shows one company anything of the other's, in either direction", async () => {
    const leaks: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.url !== "https://api.stripe.com/v1/checkout/sessions") return new Response("not here", { status: 404 });
      const id = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
      return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
    });
    const cursors = { alice: await firstPageCursor(companies.alice), bob: await firstPageCursor(companies.bob) };
    for (const [me, other, markers] of [
      [companies.alice, "bob", BOB_MARKERS],
      [companies.bob, "alice", ALICE_MARKERS],
    ] as const) {
      for (const [tool, args] of attemptsAt(other, cursors[other])) {
        // Confirmed when the tool asks (step 16), so the attempt really runs.
        const reply = await sendConfirmed((a) => call(me, tool, a), args);
        const text = companyPartOf(tool, reply);
        // Values the caller typed in may be echoed back ("No customer with the
        // email ..."): that's their own input, not the other company's data.
        const sentIn = JSON.stringify(args);
        for (const marker of markers) {
          if (!sentIn.includes(marker) && text.includes(marker)) leaks.push(`${tool} ${sentIn} showed "${marker}"`);
        }
      }
    }
    vi.restoreAllMocks();
    expect(leaks).toEqual([]);
  }, 240_000);

  it("refuses another connection's cursor with a clear message", async () => {
    const reply = await call(companies.alice, "list_orders", { cursor: await firstPageCursor(companies.bob) });
    expect(reply.result?.isError).toBe(true);
    expect((reply.result?.content as { text: string }[])[0]!.text).toContain("another connection");
  });

  it("left the other company untouched: no order created there, its admin and settings unchanged", async () => {
    const dedicated = dedicatedOwner();
    try {
      const orders = await dedicated`SELECT order_id FROM public.orders WHERE org_id = ${companies.bob.orgId} ORDER BY order_id`;
      expect(orders.map((row) => row.order_id)).toEqual(["SO-7001", "SO-7002"]);
      // Step 13: Alice's approve_report with Bob's report id was refused as
      // "not found", so his report is still waiting, approved by nobody.
      const [report] = await dedicated`
        SELECT status, approved_by FROM public.sales_reports WHERE org_id = ${companies.bob.orgId} AND report_id = ${BOB_REPORT}`;
      expect(report).toMatchObject({ status: "awaiting_approval", approved_by: null });
      // Bob changed his own threshold during the sweep; what matters is that
      // nobody from Alice's company ever wrote his row.
      const [settings] = await dedicated`
        SELECT currency, updated_by FROM public.company_settings WHERE org_id = ${companies.bob.orgId}`;
      expect(settings?.currency).toBe("EUR");
      expect([companies.bob.userId, "fixture"]).toContain(settings?.updated_by);
      // The same for his playbook (step 10).
      const [playbook] = await dedicated`
        SELECT updated_by FROM public.company_playbook WHERE org_id = ${companies.bob.orgId}`;
      expect([companies.bob.userId, "fixture"]).toContain(playbook?.updated_by);
    } finally {
      await dedicated.end();
    }
    const bobStill = await env.AUTH_DB.prepare(`SELECT "role" FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`)
      .bind(companies.bob.userId, companies.bob.orgId)
      .first();
    expect(bobStill).toEqual({ role: "admin" });
  });
});

describe.skipIf(!canRun)("resources and prompts", () => {
  // Step 07 offered no resources or prompts. Step 09 adds resources, but only
  // the MCP Apps widgets (ui://stockroom/...): fixed files of code, the same
  // for every company, holding no data. A widget's data only ever arrives in a
  // tool result, built for the caller's company. There are still no prompts.
  async function raw(user: ConnectedUser, method: string, params: Record<string, unknown>, name?: string) {
    const headers = { ...bearer(user.token), ...(name ? { "Mcp-Name": name } : {}) };
    const response = await exports.default.fetch(mcpRequest(nextId++, method, params, headers));
    return { status: response.status, body: await response.text() };
  }

  it("offer only the widgets as resources, the same list for both companies, and no prompts", async () => {
    const lists: string[] = [];
    for (const user of [companies.alice, companies.bob]) {
      const { body } = await raw(user, "resources/list", {});
      const uris = [...body.matchAll(/"uri":"([^"]+)"/g)].map((match) => match[1]!);
      expect(uris.length).toBeGreaterThan(0);
      for (const uri of uris) expect(uri).toMatch(/^ui:\/\/stockroom\/[a-z-]+\.html$/);
      lists.push(JSON.stringify(uris.sort()));
      const prompts = await raw(user, "prompts/list", {});
      expect(prompts.body).toContain("Method not found");
    }
    expect(lists[1]).toBe(lists[0]);
  });

  it.each([
    `stockroom://orgs/{bob}/orders/${BOB_ORDER}`,
    "notes://{bob}/note-1",
    "ui://widget/orders.html",
    "ui://stockroom/{bob}/orders-table.html",
  ])("refuse a guessed URI: %s", async (template) => {
    const uri = template.replace("{bob}", companies.bob.orgId);
    const { body } = await raw(companies.alice, "resources/read", { uri }, uri);
    // Not one of the server's resources: "not found" (-32602), never contents.
    expect(body).toMatch(/-32602|not found/i);
    expect(body).not.toContain('"contents"');
    for (const marker of BOB_MARKERS.filter((m) => !uri.includes(m))) expect(body).not.toContain(marker);
  });

  it("serve the same widget file to both companies, with none of either company's data in it", async () => {
    const uri = "ui://stockroom/orders-table.html";
    const alice = (await raw(companies.alice, "resources/read", { uri }, uri)).body;
    const bob = (await raw(companies.bob, "resources/read", { uri }, uri)).body;
    expect(alice).toContain('"contents"');
    expect(bob).toBe(alice.replace(/"id":\d+/, bob.match(/"id":\d+/)![0]));
    for (const marker of [...ALICE_MARKERS, ...BOB_MARKERS]) expect(alice).not.toContain(marker);
  });

  it("refuse a guessed prompt", async () => {
    const { body } = await raw(companies.alice, "prompts/get", { name: "bob_sales", arguments: {} }, "bob_sales");
    expect(body).toContain("Method not found");
    expect(body).not.toContain('"messages"');
  });
});

// Straight through the database, as the Worker's role, the way a tool's query
// runs. Here the queries have NO WHERE clause: row-level security alone must
// keep each company to its own rows.
const TABLES = [
  "categories",
  "products",
  "customers",
  "orders",
  "order_items",
  "company_settings",
  // Step 10: the playbook behind each company's company-playbook skill.
  "company_playbook",
  // Step 08: the passages and their embeddings live under the same rules.
  "policy_documents",
  "policy_passages",
  // Step 12: bulk imports and what happened to each row.
  "imports",
  "import_rows",
  // Step 13: the year-end sales reports the Workflow saves.
  "sales_reports",
];

async function orgsSeen(run: <T>(work: (tx: Tx) => Promise<T>) => Promise<T>, table: string): Promise<string[]> {
  const rows = await run((tx) => tx.unsafe(`SELECT DISTINCT org_id FROM public.${table}`));
  return rows.map((row) => String(row.org_id));
}

describe.skipIf(!canRun)("a query with its WHERE clause removed", () => {
  it("still returns only the caller's rows, in both tiers' databases", async () => {
    for (const [user, tenant] of [
      [companies.alice, { tier: "shared" as const, databaseBinding: "HYPERDRIVE" }],
      [companies.bob, { tier: "dedicated" as const, databaseBinding: "HYPERDRIVE_DEDICATED_1" }],
    ] as const) {
      const run = tenantDatabase(env, { orgId: user.orgId, ...tenant });
      for (const table of TABLES) expect(await orgsSeen(run, table), table).toEqual([user.orgId]);
    }
    // 24 transactions (12 tables, 2 databases). Alone it takes a few seconds,
    // but with the whole suite hitting Neon at once it once passed vitest's
    // 30-second limit, so it gets more time. A leak would still fail it.
  }, 90_000);

  it("returns nothing at all when no company is set", async () => {
    for (const binding of [env.HYPERDRIVE, env.HYPERDRIVE_DEDICATED_1]) {
      const sql = connect(binding);
      for (const table of TABLES) {
        const rows = await sql.begin((tx) => tx.unsafe(`SELECT org_id FROM public.${table}`));
        expect(rows, table).toHaveLength(0);
      }
    }
  });

  it("returns nothing of Bob's even if a router bug sent Alice's query to Bob's database", async () => {
    // The router never does this (test/router.test.ts); RLS is the second line.
    const wrong = connect(env.HYPERDRIVE_DEDICATED_1);
    for (const table of TABLES) {
      const rows = await forTenant(wrong, companies.alice.orgId, (tx) => tx.unsafe(`SELECT org_id FROM public.${table}`));
      expect(rows, table).toHaveLength(0);
    }
  });

  it("refuses writing a row that names the other company", async () => {
    const run = tenantDatabase(env, { orgId: companies.alice.orgId, tier: "shared", databaseBinding: "HYPERDRIVE" });
    await expect(
      run((tx) => tx`INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
                     VALUES (${companies.bob.orgId}, 'XXX', 1, 0, 'attacker')`),
    ).rejects.toThrow(/row-level security/);
  });
});
