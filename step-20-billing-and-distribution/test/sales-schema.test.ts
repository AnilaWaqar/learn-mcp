import { describe, expect, it } from "vitest";
import { hasDatabase, owner } from "./owner";

// The normalized sales schema after migrations 0002 to 0005 (run
// `npm run db:migrate` first). Read-only, apart from two writes the database
// must refuse, so these tests never change the data. They read the staging
// tables, which only the owner may, so most run as the owner.
describe.skipIf(!hasDatabase)("the normalized sales schema", () => {
  it("passes through 1NF, 2NF and 3NF with the expected row counts", async () => {
    const [row] = await owner()`
      SELECT (SELECT count(*) FROM staging.order_lines_1nf)::int AS lines_1nf,
             (SELECT count(*) FROM staging.orders_2nf)::int      AS orders_2nf,
             (SELECT count(*) FROM staging.products_2nf)::int    AS products_2nf,
             (SELECT count(*) FROM staging.customers_3nf)::int   AS customers_3nf,
             (SELECT count(*) FROM staging.categories_3nf)::int  AS categories_3nf`;
    // 328 flat rows, minus 4 multi-product rows, plus the 9 products inside them.
    expect(row).toEqual({ lines_1nf: 333, orders_2nf: 167, products_2nf: 14, customers_3nf: 12, categories_3nf: 5 });
  });

  it("loads every sale into the demo company, and the revenue still adds up", async () => {
    const [row] = await owner()`
      SELECT (SELECT count(*) FROM public.categories  WHERE org_id = 'org_demo')::int AS categories,
             (SELECT count(*) FROM public.products    WHERE org_id = 'org_demo')::int AS products,
             (SELECT count(*) FROM public.customers   WHERE org_id = 'org_demo')::int AS customers,
             (SELECT count(*) FROM public.orders      WHERE org_id = 'org_demo')::int AS orders,
             (SELECT count(*) FROM public.order_items WHERE org_id = 'org_demo')::int AS order_items,
             (SELECT sum(unit_price * quantity) FROM staging.order_lines_1nf)::text AS revenue_1nf,
             (SELECT sum(unit_price * quantity) FROM public.order_items WHERE org_id = 'org_demo')::text AS revenue`;
    expect(row).toEqual({
      categories: 5,
      products: 14,
      customers: 12,
      orders: 167,
      order_items: 333,
      revenue_1nf: "24889.74",
      revenue: "24889.74",
    });
  });

  it("settles each contradiction once: Sara in Dubai, Omar's spelling, the lamp's category", async () => {
    const sql = owner();
    const customers = await sql`
      SELECT email, name, city FROM public.customers
      WHERE org_id = 'org_demo' AND email IN ('sara.malik@example.com', 'omar.farooq@example.com')
      ORDER BY email`;
    expect(customers).toEqual([
      { email: "omar.farooq@example.com", name: "Omar Farooq", city: "Karachi" },
      { email: "sara.malik@example.com", name: "Sara Malik", city: "Dubai" },
    ]);
    const [lamp] = await sql`
      SELECT c.name AS category FROM public.products AS p
      JOIN public.categories AS c USING (org_id, category_id)
      WHERE p.org_id = 'org_demo' AND p.name = 'Desk lamp'`;
    expect(lamp?.category).toBe("Lighting");
  });

  it("keeps each sale's own price (the copy on purpose), separate from today's list price", async () => {
    const sql = owner();
    const prices = await sql`
      SELECT oi.unit_price::text AS price, count(*)::int AS sales
      FROM public.order_items AS oi
      JOIN public.products AS p USING (org_id, product_id)
      WHERE oi.org_id = 'org_demo' AND p.name = 'Wireless mouse'
      GROUP BY oi.unit_price ORDER BY oi.unit_price DESC`;
    expect(prices).toEqual([
      { price: "24.99", sales: 12 },
      { price: "22.99", sales: 14 },
    ]);
    const [mouse] = await sql`
      SELECT list_price::text AS list_price FROM public.products WHERE org_id = 'org_demo' AND name = 'Wireless mouse'`;
    expect(mouse?.list_price).toBe("22.99");
  });

  it("refuses an order that points at another company's customer", async () => {
    // The foreign key includes org_id, so (other company, demo customer id)
    // matches nothing. This is a rule of the schema itself, so it's tried as
    // the owner, which row-level security doesn't hide rows from. (As the
    // Worker's role, RLS hides the other company's customer before the
    // foreign key is even reached: see tenant-matrix.test.ts.)
    await expect(owner()`
      INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
      SELECT 'org_someone_else', 'SO-9999', customer_id, DATE '2026-01-01'
      FROM public.customers WHERE org_id = 'org_demo' LIMIT 1`).rejects.toThrow(/foreign key/);
  });

  it("refuses nonsense through CHECK constraints", async () => {
    await expect(owner()`
      UPDATE public.order_items SET quantity = 0
      WHERE org_id = 'org_demo' AND order_id = 'SO-1001'`).rejects.toThrow(/check constraint/);
  });
});
