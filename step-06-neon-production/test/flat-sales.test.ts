import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { database } from "../src/db";

// staging.flat_sales after migration 0001 (run `npm run db:migrate` first).
// The migration generates its rows with arithmetic, not random(), so these
// numbers are the same on every database. These tests also prove the anomaly
// demos (db/queries/flat_sales_anomalies.sql) rolled their changes back.
describe.skipIf(!env.DATABASE_URL)("the flat sales spreadsheet", () => {
  it("has a year of order lines: 328 rows, 167 orders, 12 customers", async () => {
    const [row] = await database(env)`
      SELECT count(*)::int                       AS rows,
             count(DISTINCT order_id)::int       AS orders,
             count(DISTINCT customer_email)::int AS customers,
             min(order_date)::text               AS first_day,
             max(order_date)::text               AS last_day
      FROM staging.flat_sales`;
    expect(row).toEqual({ rows: 328, orders: 167, customers: 12, first_day: "2025-01-02", last_day: "2025-12-27" });
  });

  it("contradicts itself: one customer in two cities, one under two names", async () => {
    const rows = await database(env)`
      SELECT customer_email,
             count(DISTINCT customer_name)::int AS names,
             count(DISTINCT customer_city)::int AS cities
      FROM staging.flat_sales
      GROUP BY customer_email
      HAVING count(DISTINCT customer_city) > 1 OR count(DISTINCT customer_name) > 1
      ORDER BY customer_email`;
    expect(rows).toEqual([
      { customer_email: "omar.farooq@example.com", names: 2, cities: 1 },
      { customer_email: "sara.malik@example.com", names: 1, cities: 2 },
    ]);
  });

  it("files one product under two categories", async () => {
    const rows = await database(env)`
      SELECT product_name FROM staging.flat_sales
      GROUP BY product_name HAVING count(DISTINCT product_category) > 1`;
    expect(rows).toEqual([{ product_name: "Desk lamp" }]);
  });

  it("knows the laptop sleeve from one row only, so deleting that order would lose it", async () => {
    const [row] = await database(env)`
      SELECT count(*)::int AS rows FROM staging.flat_sales WHERE product_name = 'Laptop sleeve 15in'`;
    expect(row?.rows).toBe(1);
  });

  it("breaks first normal form in four rows", async () => {
    const rows = await database(env)`
      SELECT order_id FROM staging.flat_sales WHERE product_name LIKE '%,%' ORDER BY order_id`;
    expect(rows.map((row) => row.order_id)).toEqual(["SO-1164", "SO-1165", "SO-1166", "SO-1167"]);
  });
});
