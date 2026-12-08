import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql";
import { connectUser, type ConnectedUser } from "./auth";
import { readReply, sendConfirmed, toolCall, type JsonRpcResponse } from "./mcp";
import { hasDatabase, owner } from "./owner";

// The draft order tools (step 11, prompt 4), called the way Claude and ChatGPT
// call them: signed in, through /mcp. The draft lives in the caller's own
// UserState Durable Object; the customers, products and the finished order in
// Neon (the dev branch). Dana's company gets the demo data; it's removed
// afterwards, new orders included.
let dana: ConnectedUser;

beforeAll(async () => {
  if (!hasDatabase) return;
  dana = await connectUser("Draft Dana");
  await owner().begin(async (tx) => {
    for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [dana.orgId, DEMO_ORG]);
  });
});

afterAll(async () => {
  if (!hasDatabase) return;
  await owner().begin(async (tx) => {
    for (const table of ["order_items", "orders", "customers", "products", "categories", "company_settings"]) {
      await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [dana.orgId]);
    }
  });
});

let nextId = 11000;
async function call(tool: string, args: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, dana.token)));
}

function structured<T>(reply: JsonRpcResponse): T {
  expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeUndefined();
  return reply.result?.structuredContent as T;
}

function errorText(reply: JsonRpcResponse): string {
  expect(reply.result?.isError).toBe(true);
  return (reply.result?.content as { text: string }[])[0]!.text;
}

type DraftView = {
  customer_email: string | null;
  customer: string | null;
  lines: { product: string; quantity: number; unit_price: number | null; line_total: number | null }[];
  line_count: number;
  estimated_total: number;
  last_submitted_order: string | null;
};
type Submitted = { order_id: string; customer: string; total: number; lines: unknown[]; draft_cleared: boolean };

async function orderCount(): Promise<number> {
  const [row] = await owner()`SELECT count(*)::int AS n FROM public.orders WHERE org_id = ${dana.orgId}`;
  return Number(row?.n);
}

describe.skipIf(!hasDatabase)("the draft order tools", () => {
  it("build a draft over several calls, priced at today's list prices", async () => {
    await sendConfirmed((args) => call("clear_draft", args));
    // The first message names the customer; later ones just add products.
    const first = structured<DraftView>(
      await call("add_to_draft", { customer_email: "Sara.Malik@example.com", product: "desk lamp", quantity: 2 }),
    );
    expect(first).toMatchObject({ customer_email: "sara.malik@example.com", customer: "Sara Malik", line_count: 1 });
    // The catalog's spelling is kept, whatever case the user typed.
    expect(first.lines).toEqual([{ product: "Desk lamp", quantity: 2, unit_price: 32, line_total: 64 }]);

    await call("add_to_draft", { product: "USB-C cable 1m", quantity: 3 });
    // The same product again adds up.
    await call("add_to_draft", { product: "Desk lamp", quantity: 1 });

    const view = structured<DraftView>(await call("view_draft"));
    expect(view.lines).toEqual([
      { product: "Desk lamp", quantity: 3, unit_price: 32, line_total: 96 },
      { product: "USB-C cable 1m", quantity: 3, unit_price: 8.99, line_total: 26.97 },
    ]);
    expect(view.estimated_total).toBe(122.97);
  });

  it("refuses an unknown customer or product, and adds nothing", async () => {
    const before = structured<DraftView>(await call("view_draft"));
    expect(
      errorText(await call("add_to_draft", { customer_email: "nobody@example.com", product: "Stapler", quantity: 1 })),
    ).toContain("No customer with the email nobody@example.com");
    expect(errorText(await call("add_to_draft", { product: "Flux capacitor", quantity: 1 }))).toContain(
      'No product named "Flux capacitor"',
    );
    // A second customer for the same draft is refused, with what to do instead.
    expect(
      errorText(await call("add_to_draft", { customer_email: "chen.wei@example.com", product: "Stapler", quantity: 1 })),
    ).toContain("clear it (clear_draft) first");
    expect(structured<DraftView>(await call("view_draft"))).toEqual(before);
  });

  it("submits the draft as one order, then empties it, and won't submit it twice", async () => {
    const before = await orderCount();
    const order = structured<Submitted>(await call("submit_draft"));
    expect(order).toMatchObject({ customer: "Sara Malik", total: 122.97, draft_cleared: true });
    expect(order.lines).toHaveLength(2);
    expect(await orderCount()).toBe(before + 1);

    // The draft is empty and says which order it became.
    const view = structured<DraftView>(await call("view_draft"));
    expect(view).toMatchObject({ line_count: 0, customer_email: null, last_submitted_order: order.order_id });

    // A second submit creates nothing.
    expect(errorText(await call("submit_draft"))).toContain(`became order ${order.order_id}; don't submit again`);
    expect(await orderCount()).toBe(before + 1);

    // The order is a normal order: list_orders shows it.
    const page = structured<{ orders: { order_id: string; total: number }[] }>(
      await call("list_orders", { customer_email: "sara.malik@example.com", limit: 1 }),
    );
    expect(page.orders[0]).toMatchObject({ order_id: order.order_id, total: 122.97 });
  });

  it("creates only one order when submit is called several times at once", async () => {
    await call("add_to_draft", { customer_email: "chen.wei@example.com", product: "Stapler", quantity: 1 });
    const before = await orderCount();
    const replies = await Promise.all([call("submit_draft"), call("submit_draft"), call("submit_draft")]);
    const succeeded = replies.filter((reply) => !reply.result?.isError);
    expect(succeeded).toHaveLength(1);
    expect(await orderCount()).toBe(before + 1);
  });

  it("keeps the draft when the order can't be saved", async () => {
    // A trigger (on the dev branch, for this test only) that fails any line
    // with quantity 999 for Dana's company, after the order row is written.
    const sql = owner();
    await sql.unsafe(`
      CREATE OR REPLACE FUNCTION public.test_fail_draft_line() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.quantity = 999 THEN RAISE EXCEPTION 'planted failure for the draft test'; END IF;
        RETURN NEW;
      END $$`);
    await sql.unsafe(`
      CREATE TRIGGER test_fail_draft_line BEFORE INSERT ON public.order_items
      FOR EACH ROW WHEN (NEW.org_id = '${dana.orgId}') EXECUTE FUNCTION public.test_fail_draft_line()`);
    try {
      await call("add_to_draft", { customer_email: "sara.malik@example.com", product: "Stapler", quantity: 1 });
      await call("add_to_draft", { product: "Notebook A5", quantity: 999 });
      const before = await orderCount();
      const text = errorText(await call("submit_draft"));
      expect(text).toContain("nothing was saved");
      expect(text).not.toContain("planted failure"); // the real error stays in the logs
      expect(await orderCount()).toBe(before);
      // The draft is still there, and not locked: it can be changed or cleared.
      const view = structured<DraftView>(await call("view_draft"));
      expect(view.lines.map((line) => [line.product, line.quantity])).toEqual([
        ["Stapler", 1],
        ["Notebook A5", 999],
      ]);
    } finally {
      await sql.unsafe("DROP TRIGGER IF EXISTS test_fail_draft_line ON public.order_items");
      await sql.unsafe("DROP FUNCTION IF EXISTS public.test_fail_draft_line()");
    }
    expect(structured<{ cleared: boolean; lines_removed: number }>(await sendConfirmed((args) => call("clear_draft", args)))).toEqual({
      cleared: true,
      lines_removed: 2,
    });
    expect(structured<DraftView>(await call("view_draft"))).toMatchObject({ line_count: 0 });
  });
});
