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
});
