import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql";
import { connectUser, type ConnectedUser } from "./auth";
import { readReply, toolCall, type JsonRpcResponse } from "./mcp";
import { hasDatabase, owner } from "./owner";

// The three sales tools against the Neon dev branch, called the way Claude and
// ChatGPT call them: signed in, through /mcp, so the Worker queries as
// stockroom_app. Alice's company gets the demo data (as `npm run db:seed`
// would, as the owner); Bob's company gets nothing. Both companies' rows are
// removed afterwards, so the dev branch keeps only what it had.
let alice: ConnectedUser;
let bob: ConnectedUser;

async function removeCompany(orgId: string): Promise<void> {
  await owner().begin(async (tx) => {
    await tx`DELETE FROM public.order_items WHERE org_id = ${orgId}`;
    await tx`DELETE FROM public.orders      WHERE org_id = ${orgId}`;
    await tx`DELETE FROM public.customers   WHERE org_id = ${orgId}`;
    await tx`DELETE FROM public.products    WHERE org_id = ${orgId}`;
    await tx`DELETE FROM public.categories  WHERE org_id = ${orgId}`;
    await tx`DELETE FROM public.company_settings WHERE org_id = ${orgId}`;
  });
}

beforeAll(async () => {
  if (!hasDatabase) return;
  alice = await connectUser("Alice");
  bob = await connectUser("Bob");
  await owner().begin(async (tx) => {
    for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [alice.orgId, DEMO_ORG]);
  });
});

afterAll(async () => {
  if (!hasDatabase) return;
  await removeCompany(alice.orgId);
  await removeCompany(bob.orgId);
});

let nextId = 7000;
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}

function structured<T>(reply: JsonRpcResponse): T {
  expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeUndefined();
  return reply.result?.structuredContent as T;
}

type Rows = { rows: Record<string, string | number | null>[] };

describe.skipIf(!hasDatabase)("describe_schema", () => {
  it("describes the five tables, with the company in every key and the caller's row counts", async () => {
    const { tables } = structured<{
      tables: { name: string; rowsInYourCompany: number; primaryKey: string; foreignKeys: string[]; description: string }[];
    }>(await call(alice, "describe_schema", {}));

    expect(tables.map((t) => t.name)).toEqual(["categories", "products", "customers", "orders", "order_items"]);
    expect(Object.fromEntries(tables.map((t) => [t.name, t.rowsInYourCompany]))).toEqual({
      categories: 5,
      products: 14,
      customers: 12,
      orders: 167,
      order_items: 333,
    });
    for (const table of tables) {
      expect(table.primaryKey).toMatch(/^PRIMARY KEY \(org_id, /);
      for (const fk of table.foreignKeys) expect(fk).toMatch(/^FOREIGN KEY \(org_id, /);
      expect(table.description, `${table.name} needs a COMMENT`).not.toBe("");
    }
  });

  it("puts the types and every constraint in its TEXT, which may be all the model sees", async () => {
    const reply = await call(alice, "describe_schema", {});
    const text = (reply.result?.content as { text: string }[])[0]!.text;
    expect(text).toContain("UNIQUE (org_id, email)");
    expect(text).toContain("UNIQUE (org_id, name)");
    expect(text).toContain("CHECK ((quantity > 0))");
    expect(text).toContain("quantity integer NOT NULL");
    expect(text).toContain("FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)");
  });

  it("can describe one table", async () => {
    const { tables } = structured<{ tables: { name: string; columns: { name: string }[] }[] }>(
      await call(alice, "describe_schema", { table: "order_items" }),
    );
    expect(tables.map((t) => t.name)).toEqual(["order_items"]);
    expect(tables[0]!.columns.map((c) => c.name)).toEqual(["org_id", "order_id", "product_id", "quantity", "unit_price"]);
  });
});

describe.skipIf(!hasDatabase)("answer_business_question", () => {
  it("adds monthly revenue up to the whole year's revenue", async () => {
    const { rows } = structured<Rows>(await call(alice, "answer_business_question", { question: "monthly_revenue" }));
    expect(rows).toHaveLength(12);
    expect(rows[0]!.month).toBe("2025-01");
    const total = rows.reduce((sum, row) => sum + Number(row.revenue), 0);
    expect(total).toBeCloseTo(24889.74, 2);
  });

  it("ranks top products and respects the limit", async () => {
    const { rows } = structured<Rows>(
      await call(alice, "answer_business_question", { question: "top_products", limit: 3 }),
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]!.product).toBe("Ergonomic chair");
    expect(Number(rows[0]!.revenue)).toBeGreaterThanOrEqual(Number(rows[1]!.revenue));
  });

  it("answers all ten questions with data", async () => {
    const questions = [
      "monthly_revenue",
      "top_products",
      "best_customers",
      "revenue_by_category",
      "revenue_by_city",
      "average_order_value",
      "sales_by_weekday",
      "repeat_customers",
      "slow_moving_products",
      "recent_orders",
    ];
    for (const question of questions) {
      const { rows } = structured<Rows>(await call(alice, "answer_business_question", { question }));
      expect(rows.length, question).toBeGreaterThan(0);
    }
  });

  it("finds the laptop sleeve among the slow movers, and shows recent orders newest first", async () => {
    const slow = structured<Rows>(
      await call(alice, "answer_business_question", { question: "slow_moving_products", limit: 1 }),
    );
    expect(slow.rows).toEqual([{ product: "Laptop sleeve 15in", list_price: 29, units_sold: 1 }]);

    const recent = structured<Rows>(
      await call(alice, "answer_business_question", { question: "recent_orders", limit: 2 }),
    );
    expect(recent.rows.map((row) => row.order_date)).toEqual(["2025-12-27", "2025-12-25"]);
  });

  it("says so when a year has no sales", async () => {
    const reply = await call(alice, "answer_business_question", { question: "monthly_revenue", year: 2024 });
    expect(structured<Rows>(reply).rows).toEqual([]);
    expect((reply.result?.content as { text: string }[])[0]!.text).toContain("No sales in 2024");
  });
});

describe.skipIf(!hasDatabase)("compare_designs", () => {
  it("shows Sara in two cities in the spreadsheet and one in the normalized tables", async () => {
    const result = structured<{ flatDesign: Rows["rows"]; normalizedDesign: Rows["rows"]; anomaly: string }>(
      await call(alice, "compare_designs", { comparison: "customer_cities" }),
    );
    expect(result.flatDesign).toEqual([
      { email: "sara.malik@example.com", cities_in_spreadsheet: "Dubai, Lahore", different_cities: 2 },
    ]);
    expect(result.normalizedDesign).toEqual([{ email: "sara.malik@example.com", city_now: "Dubai" }]);
    expect(result.anomaly).toContain("Update anomaly");
  });

  it("shows the spreadsheet can't add up revenue, but the normalized tables can", async () => {
    const result = structured<{ flatDesign: Rows["rows"]; normalizedDesign: Rows["rows"] }>(
      await call(alice, "compare_designs", { comparison: "total_revenue" }),
    );
    expect(result.flatDesign[0]!.revenue).toBeNull();
    expect(String(result.flatDesign[0]!.error)).toContain("invalid input syntax");
    expect(Number(result.flatDesign[0]!.revenue_without_unreadable_rows)).toBeLessThan(24889.74);
    expect(result.normalizedDesign).toEqual([{ revenue: 24889.74 }]);
  });

  it("runs every comparison", async () => {
    for (const comparison of ["customer_cities", "customer_names", "product_categories", "product_catalog", "total_revenue"]) {
      const result = structured<{ flatDesign: unknown[]; why: string }>(
        await call(alice, "compare_designs", { comparison }),
      );
      expect(result.flatDesign.length, comparison).toBeGreaterThan(0);
      expect(result.why, comparison).not.toBe("");
    }
  });
});

describe.skipIf(!hasDatabase)("tenant isolation", () => {
  it("shows Bob none of Alice's data: his company is empty", async () => {
    const { tables } = structured<{ tables: { rowsInYourCompany: number }[] }>(
      await call(bob, "describe_schema", {}),
    );
    expect(tables.every((t) => t.rowsInYourCompany === 0)).toBe(true);

    for (const question of ["monthly_revenue", "best_customers", "recent_orders"]) {
      const reply = await call(bob, "answer_business_question", { question });
      expect(structured<Rows>(reply).rows, question).toEqual([]);
      expect((reply.result?.content as { text: string }[])[0]!.text).toContain("no sales data yet");
    }
  });

  it("compares Bob's spreadsheet questions against his own (empty) tables, not Alice's", async () => {
    const result = structured<{ normalizedDesign: unknown[] }>(
      await call(bob, "compare_designs", { comparison: "total_revenue" }),
    );
    expect(result.normalizedDesign).toEqual([{ revenue: null }]);
  });

  it("gives Bob no orders and no sales, page or summary", async () => {
    const page = structured<{ orders: unknown[]; nextCursor: string | null }>(await call(bob, "list_orders", {}));
    expect(page).toEqual({ orders: [], nextCursor: null });
    const summary = structured<{ rows: unknown[]; totals: Record<string, number> }>(
      await call(bob, "get_sales_summary", { group_by: "customer" }),
    );
    expect(summary.rows).toEqual([]);
    expect(summary.totals).toEqual({ orders: 0, units_sold: 0, revenue: 0 });
  });
});

type Page = { orders: Record<string, string | number>[]; nextCursor: string | null };

describe.skipIf(!hasDatabase)("list_orders", () => {
  it("lets a model that reads only the TEXT page through every order with the cursor", async () => {
    // What Claude did in testing: it saw only the text, not structuredContent.
    // So the cursor must be in the text, and following it must reach every order.
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const reply = await call(alice, "list_orders", { limit: 50, ...(cursor && { cursor }) });
      const text = (reply.result?.content as { text: string }[])[0]!.text;
      for (const match of text.matchAll(/^- (SO-\d+) on /gm)) seen.add(match[1]!);
      cursor = text.match(/cursor: "([A-Za-z0-9_.-]+)"/)?.[1];
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(4);
    expect(seen.size).toBe(167);
  });

  it("pages through every order exactly once, newest first", async () => {
    const seen: string[] = [];
    const dates: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const args: Record<string, unknown> = { limit: 50, ...(cursor && { cursor }) };
      const page: Page = structured<Page>(await call(alice, "list_orders", args));
      for (const order of page.orders) {
        seen.push(String(order.order_id));
        dates.push(String(order.order_date));
      }
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 10);

    expect(pages).toBe(4); // 50 + 50 + 50 + 17
    expect(seen).toHaveLength(167);
    expect(new Set(seen).size).toBe(167);
    expect(dates).toEqual([...dates].sort().reverse());
  });

  it("adds up, across all pages, to the company's revenue", async () => {
    let total = 0;
    let cursor: string | null = null;
    do {
      const args: Record<string, unknown> = { limit: 50, ...(cursor && { cursor }) };
      const page: Page = structured<Page>(await call(alice, "list_orders", args));
      total += page.orders.reduce((sum, order) => sum + Number(order.total), 0);
      cursor = page.nextCursor;
    } while (cursor);
    expect(total).toBeCloseTo(24889.74, 2);
  });

  it("filters by customer, by product and by date range", async () => {
    const sara = structured<Page>(
      await call(alice, "list_orders", { customer_email: "SARA.MALIK@example.com", limit: 50 }),
    );
    expect(sara.orders.length).toBeGreaterThan(0);
    expect(new Set(sara.orders.map((o) => o.email))).toEqual(new Set(["sara.malik@example.com"]));

    const sleeve = structured<Page>(await call(alice, "list_orders", { product: "laptop sleeve 15in" }));
    expect(sleeve.orders.map((o) => o.order_id)).toEqual(["SO-1163"]);

    const march = structured<Page>(
      await call(alice, "list_orders", { from: "2025-03-01", to: "2025-03-31", limit: 50 }),
    );
    expect(march.orders.length).toBeGreaterThan(0);
    for (const order of march.orders) expect(String(order.order_date)).toMatch(/^2025-03-/);
  });

  it("says so when nothing matches, instead of looking like an empty company", async () => {
    const reply = await call(alice, "list_orders", { customer_email: "nobody@example.com" });
    expect(structured<Page>(reply).orders).toEqual([]);
    expect((reply.result?.content as { text: string }[])[0]!.text).toContain("No orders match these filters");
  });
});

describe.skipIf(!hasDatabase)("get_sales_summary", () => {
  type Summary = { rows: Record<string, string | number>[]; totals: Record<string, number> };

  it("groups by month, product and customer, each adding up to the same revenue", async () => {
    for (const group_by of ["month", "product", "customer"]) {
      const { rows, totals } = structured<Summary>(
        await call(alice, "get_sales_summary", { group_by, limit: 50 }),
      );
      expect(totals).toEqual({ orders: 167, units_sold: expect.any(Number), revenue: 24889.74 });
      const sum = rows.reduce((total, row) => total + Number(row.revenue), 0);
      expect(sum, group_by).toBeCloseTo(24889.74, 2);
    }
  });

  it("respects a date range and the limit", async () => {
    const q1 = structured<Summary>(
      await call(alice, "get_sales_summary", { group_by: "month", from: "2025-01-01", to: "2025-03-31" }),
    );
    expect(q1.rows.map((row) => row.month)).toEqual(["2025-01", "2025-02", "2025-03"]);

    const top3 = structured<Summary>(await call(alice, "get_sales_summary", { group_by: "product", limit: 3 }));
    expect(top3.rows).toHaveLength(3);
    expect(top3.rows[0]!.product).toBe("Ergonomic chair");
  });
});

// These run last: they add orders to Alice's company, which the tests above
// count. Her company is deleted afterwards, new orders included.
describe.skipIf(!hasDatabase)("create_order", () => {
  type Created = {
    order_id: string;
    order_date: string;
    customer: string;
    lines: { product: string; quantity: number; unit_price: number; line_total: number }[];
    total: number;
  };

  async function aliceOrderCount(): Promise<number> {
    const [row] = await owner()`SELECT count(*)::int AS n FROM public.orders WHERE org_id = ${alice.orgId}`;
    return Number(row?.n);
  }

  function errorText(reply: JsonRpcResponse): string {
    expect(reply.result?.isError).toBe(true);
    return (reply.result?.content as { text: string }[])[0]!.text;
  }

  it("creates the order and its lines, copying today's list price into each line", async () => {
    const order = structured<Created>(
      await call(alice, "create_order", {
        customer_email: "Sara.Malik@example.com",
        lines: [
          { product: "desk lamp", quantity: 2 },
          { product: "USB-C cable 1m", quantity: 3 },
        ],
      }),
    );
    // Her company's highest number was SO-1167.
    expect(order.order_id).toBe("SO-1168");
    expect(order.customer).toBe("Sara Malik");
    expect(order.lines).toEqual([
      { product: "Desk lamp", quantity: 2, unit_price: 32, line_total: 64 },
      { product: "USB-C cable 1m", quantity: 3, unit_price: 8.99, line_total: 26.97 },
    ]);
    expect(order.total).toBe(90.97);

    // It's now Sara's newest order, and it counts in the revenue.
    const page = structured<Page>(
      await call(alice, "list_orders", { customer_email: "sara.malik@example.com", limit: 1 }),
    );
    expect(page.orders[0]).toMatchObject({
      order_id: "SO-1168",
      products: "2 x Desk lamp, 3 x USB-C cable 1m",
      lines: 2,
      total: 90.97,
    });
    // The products are in the text too, so "what did Sara order?" can be
    // answered by a client that shows the model only the text.
    const listed = await call(alice, "list_orders", { customer_email: "sara.malik@example.com", limit: 1 });
    expect((listed.result?.content as { text: string }[])[0]!.text).toContain(
      "- SO-1168 on ",
    );
    expect((listed.result?.content as { text: string }[])[0]!.text).toContain(
      "Sara Malik, 2 x Desk lamp, 3 x USB-C cable 1m, total 90.97",
    );
    const summary = structured<{ totals: Record<string, number> }>(
      await call(alice, "get_sales_summary", { group_by: "month" }),
    );
    expect(summary.totals.revenue).toBeCloseTo(24889.74 + 90.97, 2);
  });

  it("refuses an unknown customer or product, and writes nothing", async () => {
    const before = await aliceOrderCount();
    expect(
      errorText(
        await call(alice, "create_order", {
          customer_email: "nobody@example.com",
          lines: [{ product: "Stapler", quantity: 1 }],
        }),
      ),
    ).toContain("No customer with the email nobody@example.com");
    expect(
      errorText(
        await call(alice, "create_order", {
          customer_email: "sara.malik@example.com",
          lines: [
            { product: "Stapler", quantity: 1 },
            { product: "Flux capacitor", quantity: 1 },
          ],
        }),
      ),
    ).toContain('No product named "Flux capacitor"');
    expect(await aliceOrderCount()).toBe(before);
  });

  it("saves all or nothing: if a line fails after the order is written, the order is rolled back too", async () => {
    // A trigger (on the dev branch, for this test only) that makes any line
    // with quantity 999 for Alice's company fail. The order row is already
    // inserted by then, so if the transaction didn't roll back, it would stay.
    const sql = owner();
    await sql.unsafe(`
      CREATE OR REPLACE FUNCTION public.test_fail_line() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.quantity = 999 THEN RAISE EXCEPTION 'planted failure for the atomicity test'; END IF;
        RETURN NEW;
      END $$`);
    await sql.unsafe(`
      CREATE TRIGGER test_fail_line BEFORE INSERT ON public.order_items
      FOR EACH ROW WHEN (NEW.org_id = '${alice.orgId}') EXECUTE FUNCTION public.test_fail_line()`);
    try {
      const before = await aliceOrderCount();
      const text = errorText(
        await call(alice, "create_order", {
          customer_email: "sara.malik@example.com",
          lines: [
            { product: "Stapler", quantity: 1 },
            { product: "Notebook A5", quantity: 999 },
          ],
        }),
      );
      expect(text).toContain("nothing was saved");
      expect(text).not.toContain("planted failure"); // the real error stays in the logs
      expect(await aliceOrderCount()).toBe(before);
    } finally {
      await sql.unsafe("DROP TRIGGER IF EXISTS test_fail_line ON public.order_items");
      await sql.unsafe("DROP FUNCTION IF EXISTS public.test_fail_line()");
    }
  });

  it("gives orders created at the same moment different numbers", async () => {
    const replies = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(alice, "create_order", {
          customer_email: "chen.wei@example.com",
          lines: [{ product: "Stapler", quantity: 1 }],
        }),
      ),
    );
    const ids = replies.map((reply) => structured<Created>(reply).order_id);
    expect(new Set(ids).size).toBe(5);
  });

  it("can't create an order for another company's customer", async () => {
    // Sara is Alice's company's customer. To Bob, she doesn't exist.
    expect(
      errorText(
        await call(bob, "create_order", {
          customer_email: "sara.malik@example.com",
          lines: [{ product: "Stapler", quantity: 1 }],
        }),
      ),
    ).toContain("No customer with the email");
  });
});
