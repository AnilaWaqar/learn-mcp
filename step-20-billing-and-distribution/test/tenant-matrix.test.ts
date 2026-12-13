import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { database, type Tx } from "../src/db";
import { BUSINESS_QUESTIONS, COMPARISONS, QUESTIONS, describeSchema, listOrders, salesSummary } from "../src/sales";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql";
import { forTenant } from "../src/tenant-db";
import { connectUser, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply, sendConfirmed, toolCall, type JsonRpcResponse } from "./mcp";
import { hasDatabase, owner } from "./owner";

// THE DATA MATRIX (book lesson 19.12): act as one company against every table
// and every tool, and find nothing of the other company's.
//
// Two companies with DIFFERENT data, so a leak shows: Alice's company gets the
// demo sales (Sara Malik, the ergonomic chair...), Bob's a small set of its
// own (Bob Widget, bob.customer@bob.example). Then three layers are checked:
//   1. the tables, as the Worker's role, through row-level security;
//   2. every tool, through /mcp, as a signed-in user;
//   3. the code's own WHERE filters, as the owner (who bypasses RLS), so the
//      application would still be safe if RLS were ever off.
// Each layer returns a list of problems; an empty list means it holds. The
// planted-bug tests at the end prove each layer really catches what it should.

let alice: ConnectedUser;
let bob: ConnectedUser;

// Values that exist only in one company's data. (Not "SO-1001": a column
// COMMENT uses it as an example, so describe_schema shows it to everyone.)
const ALICE_MARKERS = ["sara.malik@example.com", "Ergonomic chair", "Omar Farooq"];
const BOB_MARKERS = ["bob.customer@bob.example", "Bob Widget", "Bob Category"];
const TABLES = ["categories", "products", "customers", "orders", "order_items"] as const;

async function removeCompany(orgId: string): Promise<void> {
  await owner().begin(async (tx) => {
    // policy_documents first; its passages go with it (ON DELETE CASCADE).
    for (const table of ["billing_events", "billing_checkouts", "company_plans", "imports", "policy_documents", "order_items", "orders", "customers", "products", "categories", "company_settings", "company_playbook"]) {
      await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [orgId]);
    }
  });
}

beforeAll(async () => {
  if (!hasDatabase) return;
  alice = await connectUser("Matrix Alice");
  bob = await connectUser("Matrix Bob");
  await owner().begin(async (tx) => {
    for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [alice.orgId, DEMO_ORG]);
    // Bob's own, different data: one of everything.
    const [category] = await tx`
      INSERT INTO public.categories (org_id, name) VALUES (${bob.orgId}, 'Bob Category') RETURNING category_id`;
    const [product] = await tx`
      INSERT INTO public.products (org_id, category_id, name, list_price)
      VALUES (${bob.orgId}, ${category!.category_id}, 'Bob Widget', 5.00) RETURNING product_id`;
    const [customer] = await tx`
      INSERT INTO public.customers (org_id, name, email, city)
      VALUES (${bob.orgId}, 'Bob Customer', 'bob.customer@bob.example', 'Leeds') RETURNING customer_id`;
    await tx`
      INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
      VALUES (${bob.orgId}, 'SO-2001', ${customer!.customer_id}, DATE '2025-06-01')`;
    await tx`
      INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
      VALUES (${bob.orgId}, 'SO-2001', ${product!.product_id}, 3, 5.00)`;
  });
});

afterAll(async () => {
  if (!hasDatabase) return;
  await removeCompany(alice.orgId);
  await removeCompany(bob.orgId);
});

// ---------------------------------------------------------------------------
// Layer 1: the tables, through row-level security, as the Worker's role.

// A plain transaction with NO company set: what a query outside forTenant gets.
async function withoutTenant<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
  return database(env).begin(work) as Promise<T>;
}

type Runner = <T>(orgId: string, work: (tx: Tx) => Promise<T>) => Promise<T>;
const throughForTenant: Runner = (orgId, work) => forTenant(database(env), orgId, work);

async function tableProblems(run: Runner = throughForTenant): Promise<string[]> {
  const problems: string[] = [];
  for (const [me, other] of [
    [alice, bob],
    [bob, alice],
  ] as const) {
    for (const table of TABLES) {
      const rows = await run(me.orgId, (tx) =>
        tx.unsafe(`SELECT org_id, count(*)::int AS n FROM public.${table} GROUP BY org_id`),
      );
      const seen = new Map(rows.map((row) => [String(row.org_id), Number(row.n)]));
      if (!seen.get(me.orgId)) problems.push(`${me === alice ? "Alice" : "Bob"} can't see their own ${table}`);
      if (seen.has(other.orgId)) problems.push(`${me === alice ? "Alice" : "Bob"} can see the other company's ${table}`);
      for (const org of seen.keys()) {
        if (org !== me.orgId && org !== other.orgId) problems.push(`${table} shows rows of a third company (${org.slice(0, 6)}…)`);
      }
    }
  }
  return problems;
}

// Writing a row for the OTHER company must be refused (WITH CHECK).
async function writeProblems(): Promise<string[]> {
  const problems: string[] = [];
  const [bobCustomer] = await owner()`SELECT customer_id FROM public.customers WHERE org_id = ${bob.orgId}`;
  try {
    await forTenant(database(env), alice.orgId, (tx) =>
      tx`INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
         VALUES (${bob.orgId}, 'SO-666', ${bobCustomer!.customer_id}, DATE '2026-01-01')`,
    );
    problems.push("Alice could write an order into Bob's company");
  } catch (error) {
    if (!/row-level security/.test(String(error))) problems.push(`unexpected error: ${String(error).slice(0, 80)}`);
  }
  return problems;
}

describe.skipIf(!hasDatabase)("layer 1: the tables, through row-level security", () => {
  it("shows each company all of its own rows in every table, and none of the other's", async () => {
    expect(await tableProblems()).toEqual([]);
  });

  it("shows nothing at all when no company is set (it fails closed)", async () => {
    for (const table of TABLES) {
      const [row] = await withoutTenant((tx) => tx.unsafe(`SELECT count(*)::int AS n FROM public.${table}`));
      expect(row?.n, table).toBe(0);
    }
  });

  it("refuses writing a row into another company", async () => {
    expect(await writeProblems()).toEqual([]);
  });

  it("forgets the company when the transaction ends, so a reused connection can't carry it over", async () => {
    const sql = database(env);
    const reserved = await sql.reserve();
    try {
      // One transaction on this connection that sets Alice's company...
      await reserved`BEGIN`;
      await reserved`SELECT set_config('app.tenant_id', ${alice.orgId}, true)`;
      await reserved`COMMIT`;
      // ...then, on the same connection after it: no company any more.
      const [after] = await reserved`SELECT coalesce(current_setting('app.tenant_id', true), '') AS tenant`;
      expect(after?.tenant).toBe("");
      const [orders] = await reserved`SELECT count(*)::int AS n FROM public.orders`;
      expect(orders?.n).toBe(0);
    } finally {
      reserved.release();
    }
  });
});

// ---------------------------------------------------------------------------
// Layer 2: every tool, through /mcp, as a signed-in user.

let nextId = 9000;
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}

// Every call each company makes. If a tool is added and not listed here, the
// coverage test below fails, so the matrix can't silently miss a tool.
function callsFor(other: "alice" | "bob"): [string, Record<string, unknown>][] {
  const otherCustomer = other === "alice" ? "sara.malik@example.com" : "bob.customer@bob.example";
  const otherProduct = other === "alice" ? "Ergonomic chair" : "Bob Widget";
  return [
    ["describe_schema", {}],
    ...QUESTIONS.map((question): [string, Record<string, unknown>] => [
      "answer_business_question",
      { question, limit: 50 },
    ]),
    ...COMPARISONS.map((comparison): [string, Record<string, unknown>] => ["compare_designs", { comparison }]),
    ["list_orders", { limit: 50 }],
    ["list_orders", { customer_email: otherCustomer }],
    ["list_orders", { product: otherProduct }],
    ["get_sales_summary", { group_by: "month", limit: 50 }],
    ["get_sales_summary", { group_by: "product", limit: 50 }],
    ["get_sales_summary", { group_by: "customer", limit: 50 }],
    // The OrderForm widget (step 09): its customers and products, then the
    // create_order it sends through the host, aimed at the other company.
    ["open_order_form", {}],
    ["create_order", { customer_email: otherCustomer, lines: [{ product: otherProduct, quantity: 1 }] }],
    ["list_company_members", {}],
    ["list_my_companies", {}],
    ["get_company_settings", {}],
    ["update_company_settings", { sales_threshold: 777 }],
    // The playbook (step 10) is written only to the caller's own company.
    ["update_company_playbook", { product_terms: ["Matrix test term"] }],
    // Adding or removing someone never touches another company: an unknown
    // address, and the other company's customer, who isn't a member here.
    ["invite_member", { email: "nobody@nowhere.example" }],
    ["remove_member", { email: otherCustomer }],
    // Invitations (step 16) are addressed to the caller's own email: a guessed
    // invitation id finds nothing, and nothing of the other company's is listed.
    ["list_my_invitations", {}],
    ["accept_invitation", { invitation_id: "00000000-0000-4000-8000-000000000000" }],
    ["decline_invitation", { invitation_id: "00000000-0000-4000-8000-000000000000" }],
    // Search by meaning (step 08): asked about the other company's product and
    // customer by name, it must still return nothing of theirs.
    ["search_sales_policy", { question: `What discount can ${otherCustomer} get on ${otherProduct}?` }],
    ["find_products", { description: otherProduct }],
    // An admin adding a document only ever writes to their own company.
    ["add_policy_document", { document_id: "matrix-test", text: "# Matrix test\n\n1. A rule written only for the matrix test." }],
    // The draft order (step 11), aimed at the other company's customer and
    // product: refused as unknown, and the caller's own draft (in their own
    // Durable Object) shows nothing of the other company's.
    ["add_to_draft", { customer_email: otherCustomer, product: otherProduct, quantity: 1 }],
    ["view_draft", {}],
    ["submit_draft", {}],
    ["clear_draft", {}],
    // Bulk import (step 12): the other company's customer and product in a
    // CSV. It's queued for the caller's own company, where both are unknown,
    // so the consumer writes nothing. A guessed import id finds nothing.
    ["bulk_import_orders", { csv: `customer_email,product,quantity,order_date\n${otherCustomer},${otherProduct},1,2025-01-15` }],
    ["get_import_status", { import_id: "00000000-0000-4000-8000-000000000000" }],
    // Sales reports (step 13): a report is started for the caller's OWN
    // company (the envelope comes from the token), and a guessed report id
    // finds nothing.
    ["start_sales_report", { year: 2025 }],
    // The same job as a task (step 14): this client declares no Tasks, so it
    // gets the ordinary answer, for its own company only.
    ["generate_sales_report", { year: 2025 }],
    ["get_report_status", { report_id: "00000000-0000-4000-8000-000000000000" }],
    ["approve_report", { report_id: "00000000-0000-4000-8000-000000000000" }],
    ["cancel_sales_report", { report_id: "00000000-0000-4000-8000-000000000000" }],
    // Events (step 15): only the caller's own company's events; a made-up
    // cursor reads nothing.
    ["list_recent_events", { limit: 50 }],
    ["list_recent_events", { since_cursor: "0" }],
    // The dashboard (step 19): every panel kind over every date, so the other
    // company's names would show if a panel ever crossed over.
    ...ALL_PANELS.map((panels): [string, Record<string, unknown>] => [
      "show_dashboard",
      { title: "Matrix", period: "custom", from: "2000-01-01", to: "2030-12-31", panels },
    ]),
    ["get_sales_forecast", { months: 6 }],
    // Plans (step 20): both act only for the token's company. upgrade_plan's
    // call to Stripe is stood in for below, so the sweep needs no network.
    ["get_my_plan", {}],
    ["upgrade_plan", { plan: "pro" }],
  ];
}

// Every dashboard panel kind, in groups of at most four (one call each).
const ALL_PANELS = [
  [{ kind: "kpis" }, { kind: "trend" }, { kind: "ranking", by: "product", limit: 10 }, { kind: "ranking", by: "customer", limit: 10 }],
  [{ kind: "orders", limit: 10 }, { kind: "forecast", months: 6 }, { kind: "draft" }, { kind: "imports" }],
  [{ kind: "reports" }],
];

// What a reply may legitimately contain from outside the caller's company:
// compare_designs shows the shared demo spreadsheet, which has no company.
function companyPartOf(tool: string, reply: JsonRpcResponse): string {
  const result = structuredClone(reply.result ?? {}) as Record<string, unknown>;
  if (tool === "compare_designs") {
    delete (result.structuredContent as Record<string, unknown> | undefined)?.flatDesign;
    result.content = []; // the text repeats the spreadsheet rows
  }
  return JSON.stringify(result);
}

describe.skipIf(!hasDatabase)("layer 2: every tool, as a signed-in user", () => {
  it("covers every tool the server lists", async () => {
    const reply = await readReply(
      await exports.default.fetch(mcpRequest(nextId++, "tools/list", {}, bearer(alice.token))),
    );
    const listed = (reply.result?.tools as { name: string }[]).map((tool) => tool.name).sort();
    const covered = [...new Set(callsFor("bob").map(([tool]) => tool))].sort();
    expect(covered).toEqual(listed);
  });

  it("never shows one company anything of the other's, from any tool", async () => {
    const leaks: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.url !== "https://api.stripe.com/v1/checkout/sessions") return new Response("not here", { status: 404 });
      const id = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
      return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
    });
    for (const [me, otherName, otherMarkers, myName] of [
      [alice, "bob", BOB_MARKERS, "Matrix Bob"],
      [bob, "alice", ALICE_MARKERS, "Matrix Alice"],
    ] as const) {
      for (const [tool, args] of callsFor(otherName)) {
        // Confirmed when the tool asks (step 16), so the attempt really runs.
        const text = companyPartOf(tool, await sendConfirmed((a) => call(me, tool, a), args));
        // A value the caller typed in may be repeated back ("No customer with
        // the email ..."): that's their own input, not the other company's data.
        const sentIn = JSON.stringify(args);
        for (const marker of [...otherMarkers, myName]) {
          if (sentIn.includes(marker)) continue;
          if (text.includes(marker)) leaks.push(`${tool} ${JSON.stringify(args)} showed "${marker}"`);
        }
      }
    }
    vi.restoreAllMocks();
    expect(leaks).toEqual([]);
    // About 70 tool calls through the whole stack (sign-in, Hyperdrive, Neon);
    // step 19's dashboard calls added about ten.
  }, 300_000);

  it("still shows each company its own data", async () => {
    const aliceOrders = await call(alice, "list_orders", { customer_email: "sara.malik@example.com" });
    expect(JSON.stringify(aliceOrders.result)).toContain("SO-1");
    const bobOrders = await call(bob, "list_orders", {});
    expect(JSON.stringify(bobOrders.result)).toContain("SO-2001");
  });

  it("answers 'not found' the same way for another company's customer as for one that doesn't exist", async () => {
    const text = async (email: string) => {
      const reply = await call(bob, "create_order", { customer_email: email, lines: [{ product: "Bob Widget", quantity: 1 }] });
      return (reply.result?.content as { text: string }[])[0]!.text.replace(email, "<email>");
    };
    // Sara exists, in Alice's company. To Bob, that must look like no one at all.
    expect(await text("sara.malik@example.com")).toBe(await text("never.existed@example.com"));
  });
});

// ---------------------------------------------------------------------------
// Layer 3: the code's own WHERE filters, as the owner (row-level security off).

type QueryUnderTest = { name: string; run: (tx: Tx, orgId: string) => Promise<unknown> };

const REAL_QUERIES: QueryUnderTest[] = [
  { name: "describeSchema", run: (tx, orgId) => describeSchema(tx, orgId) },
  ...QUESTIONS.map((question) => ({
    name: `answer_business_question ${question}`,
    run: (tx: Tx, orgId: string) => BUSINESS_QUESTIONS[question].run(tx, { orgId, year: null, limit: 50 }),
  })),
  {
    name: "listOrders",
    run: (tx, orgId) => listOrders(tx, orgId, { from: null, to: null, customerEmail: null, product: null }, 50, null),
  },
  ...(["month", "product", "customer"] as const).map((groupBy) => ({
    name: `salesSummary ${groupBy}`,
    run: (tx: Tx, orgId: string) => salesSummary(tx, orgId, { groupBy, from: null, to: null, limit: 50 }),
  })),
];

async function applicationFilterProblems(queries: QueryUnderTest[]): Promise<string[]> {
  const problems: string[] = [];
  for (const query of queries) {
    // As the owner, who bypasses RLS: only the query's own WHERE stands
    // between Bob's rows and Alice's answer.
    const result = await owner().begin((tx) => query.run(tx as unknown as Tx, alice.orgId));
    const text = JSON.stringify(result);
    for (const marker of BOB_MARKERS) if (text.includes(marker)) problems.push(`${query.name} showed "${marker}"`);
  }
  return problems;
}

describe.skipIf(!hasDatabase)("layer 3: the code's own filters, even without row-level security", () => {
  it("filters every query to the caller's company by itself", async () => {
    expect(await applicationFilterProblems(REAL_QUERIES)).toEqual([]);
    // 15 queries as Alice, each in its own transaction, one after another. Alone
    // it takes a few seconds, but with the whole suite hitting Neon at once it
    // once passed vitest's 30-second limit (step 10, prompt 6), so it gets
    // more time. A leak would still fail it.
  }, 90_000);
});

// ---------------------------------------------------------------------------
// The planted bugs. Each is a mistake that really happens; each must be caught.

describe.skipIf(!hasDatabase)("planted bugs the matrix must catch", () => {
  it("bug 1: a query with no WHERE clause", async () => {
    // A 'top customers' that forgot `WHERE org_id = ...`.
    const forgotWhere: QueryUnderTest = {
      name: "buggy top customers",
      run: (tx) => tx`SELECT name, email FROM public.customers ORDER BY name LIMIT 500`,
    };
    // Layer 3 (the code's own filters) catches it...
    expect(await applicationFilterProblems([forgotWhere])).toContain('buggy top customers showed "bob.customer@bob.example"');
    // ...and row-level security alone would still have hidden Bob's rows:
    // that's why there are two layers.
    const throughRls = await forTenant(database(env), alice.orgId, (tx) => forgotWhere.run(tx, alice.orgId));
    expect(JSON.stringify(throughRls)).not.toContain("bob.customer@bob.example");
  });

  it("bug 2: a policy whose WITH CHECK lets any company's rows be written", async () => {
    // Postgres reuses USING for writes when a FOR ALL policy has no WITH
    // CHECK at all, so the real-world version of this bug is a check that
    // allows anything: WITH CHECK (true).
    const sql = owner();
    await sql`ALTER POLICY tenant_isolation ON public.orders WITH CHECK (true)`;
    try {
      expect(await writeProblems()).toContain("Alice could write an order into Bob's company");
    } finally {
      await sql`ALTER POLICY tenant_isolation ON public.orders
                WITH CHECK (org_id = current_setting('app.tenant_id', true))`;
      await sql`DELETE FROM public.orders WHERE org_id = ${bob.orgId} AND order_id = 'SO-666'`;
    }
    // Restored: the matrix passes again.
    expect(await writeProblems()).toEqual([]);
  });

  it("bug 3: a query run outside forTenant", async () => {
    // The same queries, but without setting the company first.
    const outsideForTenant: Runner = (_orgId, work) => withoutTenant(work);
    const problems = await tableProblems(outsideForTenant);
    // RLS fails closed, so nothing leaks, but each company's own data is
    // missing: the matrix reports it, and the bug can't ship unnoticed.
    expect(problems).toContain("Alice can't see their own orders");
    expect(problems.some((problem) => problem.includes("can see the other company's"))).toBe(false);
  });

  it("and no function can skip row-level security on the role's behalf (no SECURITY DEFINER)", async () => {
    const definers = await owner()`
      SELECT p.proname FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
      WHERE p.prosecdef AND n.nspname IN ('public', 'staging')`;
    expect(definers).toEqual([]);
  });
});
