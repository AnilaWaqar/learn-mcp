// Every query the sales tools run. Three rules hold for all of them:
//
// 1. The SQL is fixed, written and reviewed here. The model picks WHICH
//    question to ask (an enum), never the SQL itself, so it can't read or
//    change anything we didn't write.
// 2. Values go in as parameters. Neon's sql`...` tagged template sends each
//    ${value} separately from the SQL text, so a value can never become SQL.
// 3. Every query on company data filters on org_id = the caller's company,
//    which comes from the verified token (identity.ts), never from the model.
//
// Money comes back from Postgres as `numeric`, which the driver returns as a
// string to avoid rounding. We round to cents in SQL and cast to float8, so
// the tools return plain numbers.
import type { Tx } from "./db";
import { writeOrderEvents } from "./event-outbox";

export type Row = Record<string, string | number | boolean | null>;

// ---------------------------------------------------------------------------
// describe_schema

// The tables the tools work with. staging.* (the spreadsheet and the 1NF to
// 3NF steps) and schema_migrations are left out on purpose.
export const SALES_TABLES = ["categories", "products", "customers", "orders", "order_items"] as const;
export type SalesTable = (typeof SALES_TABLES)[number];

export interface TableDescription {
  name: SalesTable;
  description: string;
  rowsInYourCompany: number;
  columns: { name: string; type: string; required: boolean; description: string }[];
  primaryKey: string;
  foreignKeys: string[];
  unique: string[];
  checks: string[];
}

// Read from Postgres's own catalog, so the description is always the real,
// current schema (and its COMMENTs from migration 0006).
export async function describeSchema(sql: Tx, orgId: string, only?: SalesTable): Promise<TableDescription[]> {
  const tables: string[] = only ? [only] : [...SALES_TABLES];

  const columns = await sql`
    SELECT c.relname                                AS table_name,
           obj_description(c.oid, 'pg_class')       AS table_comment,
           a.attname                                AS column_name,
           format_type(a.atttypid, a.atttypmod)     AS data_type,
           a.attnotnull                             AS required,
           col_description(c.oid, a.attnum)         AS column_comment
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE n.nspname = 'public' AND c.relname = ANY(${tables}::text[])
    ORDER BY array_position(${tables}::text[], c.relname::text), a.attnum`;

  const constraints = await sql`
    SELECT cl.relname                     AS table_name,
           con.contype                    AS kind,
           pg_get_constraintdef(con.oid)  AS definition
    FROM pg_constraint AS con
    JOIN pg_class AS cl ON cl.oid = con.conrelid
    JOIN pg_namespace AS n ON n.oid = cl.relnamespace
    WHERE n.nspname = 'public' AND cl.relname = ANY(${tables}::text[])
    ORDER BY cl.relname, con.contype, con.conname`;

  // How many rows of each table belong to the caller's company.
  const [counts] = await sql`
    SELECT (SELECT count(*) FROM public.categories  WHERE org_id = ${orgId})::int AS categories,
           (SELECT count(*) FROM public.products    WHERE org_id = ${orgId})::int AS products,
           (SELECT count(*) FROM public.customers   WHERE org_id = ${orgId})::int AS customers,
           (SELECT count(*) FROM public.orders      WHERE org_id = ${orgId})::int AS orders,
           (SELECT count(*) FROM public.order_items WHERE org_id = ${orgId})::int AS order_items`;

  return tables.map((name) => {
    const own = columns.filter((column) => column.table_name === name);
    const defs = (kind: string) =>
      constraints.filter((c) => c.table_name === name && c.kind === kind).map((c) => String(c.definition));
    return {
      name: name as SalesTable,
      description: String(own[0]?.table_comment ?? ""),
      rowsInYourCompany: Number(counts?.[name] ?? 0),
      columns: own.map((column) => ({
        name: String(column.column_name),
        type: String(column.data_type),
        required: Boolean(column.required),
        description: String(column.column_comment ?? ""),
      })),
      primaryKey: defs("p")[0] ?? "",
      foreignKeys: defs("f"),
      unique: defs("u"),
      checks: defs("c"),
    };
  });
}

// ---------------------------------------------------------------------------
// answer_business_question

export const QUESTIONS = [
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
] as const;
export type Question = (typeof QUESTIONS)[number];

export interface QuestionInput {
  orgId: string;
  year: number | null; // null: all years
  limit: number;
}

interface QuestionDefinition {
  // What the question answers, shown to the model in the tool description.
  description: string;
  // Whether `limit` changes the answer (for the reply text).
  usesLimit: boolean;
  run: (sql: Tx, input: QuestionInput) => Promise<Row[]>;
}

export const BUSINESS_QUESTIONS: Record<Question, QuestionDefinition> = {
  // These three are the same queries as get_sales_summary (grouped by month,
  // product or customer), so they share its code: one place to fix or speed up.
  monthly_revenue: {
    description: "revenue, orders and units sold for each month, oldest first",
    usesLimit: false,
    run: (sql, { orgId, year, limit }) => salesSummary(sql, orgId, { groupBy: "month", ...yearRange(year), limit }),
  },
  top_products: {
    description: "best-selling products by revenue, with their category and units sold",
    usesLimit: true,
    run: (sql, { orgId, year, limit }) => salesSummary(sql, orgId, { groupBy: "product", ...yearRange(year), limit }),
  },
  best_customers: {
    description: "customers who spent the most, with their city and number of orders",
    usesLimit: true,
    run: (sql, { orgId, year, limit }) => salesSummary(sql, orgId, { groupBy: "customer", ...yearRange(year), limit }),
  },
  revenue_by_category: {
    description: "revenue and units sold for each product category, largest first",
    usesLimit: false,
    run: (sql, { orgId, year }) => sql`
      SELECT c.name                                             AS category,
             sum(oi.quantity)::int                              AS units_sold,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.order_items AS oi
      JOIN public.orders     AS o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN public.products   AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = ${orgId}
        AND (${year}::int IS NULL OR extract(year FROM o.order_date) = ${year}::int)
      GROUP BY c.name
      ORDER BY revenue DESC, c.name` as Promise<Row[]>,
  },
  revenue_by_city: {
    description: "revenue and number of customers for each city where customers live now, largest first",
    usesLimit: false,
    run: (sql, { orgId, year }) => sql`
      SELECT cu.city                                            AS city,
             count(DISTINCT cu.customer_id)::int                AS customers,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.orders AS o
      JOIN public.customers   AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = ${orgId}
        AND (${year}::int IS NULL OR extract(year FROM o.order_date) = ${year}::int)
      GROUP BY cu.city
      ORDER BY revenue DESC, cu.city` as Promise<Row[]>,
  },
  average_order_value: {
    description: "number of orders and the average, smallest and largest order total",
    usesLimit: false,
    run: (sql, { orgId, year }) => sql`
      SELECT count(*)::int                    AS orders,
             round(avg(total), 2)::float8     AS average_order_value,
             round(min(total), 2)::float8     AS smallest_order,
             round(max(total), 2)::float8     AS largest_order
      FROM (
        SELECT o.order_id, sum(oi.quantity * oi.unit_price) AS total
        FROM public.orders AS o
        JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = ${orgId}
          AND (${year}::int IS NULL OR extract(year FROM o.order_date) = ${year}::int)
        GROUP BY o.order_id
      ) AS per_order
      HAVING count(*) > 0` as Promise<Row[]>,
  },
  sales_by_weekday: {
    description: "orders and revenue for each day of the week, Monday first",
    usesLimit: false,
    run: (sql, { orgId, year }) => sql`
      SELECT to_char(o.order_date, 'FMDay')                     AS weekday,
             count(DISTINCT o.order_id)::int                    AS orders,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM public.orders AS o
      JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = ${orgId}
        AND (${year}::int IS NULL OR extract(year FROM o.order_date) = ${year}::int)
      GROUP BY extract(isodow FROM o.order_date), to_char(o.order_date, 'FMDay')
      ORDER BY extract(isodow FROM o.order_date)` as Promise<Row[]>,
  },
  repeat_customers: {
    description: "customers who ordered more than once, most orders first, with their first and last order dates",
    usesLimit: true,
    run: (sql, { orgId, year, limit }) => sql`
      SELECT cu.name                          AS customer,
             count(*)::int                    AS orders,
             min(o.order_date)::text          AS first_order,
             max(o.order_date)::text          AS last_order
      FROM public.orders AS o
      JOIN public.customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE o.org_id = ${orgId}
        AND (${year}::int IS NULL OR extract(year FROM o.order_date) = ${year}::int)
      GROUP BY cu.customer_id, cu.name
      HAVING count(*) > 1
      ORDER BY orders DESC, cu.name
      LIMIT ${limit}` as Promise<Row[]>,
  },
  slow_moving_products: {
    description: "products that sold the fewest units, including any that never sold",
    usesLimit: true,
    // A LEFT JOIN keeps products with no sales at all (0 units), and the year
    // filter sits in the join, so it narrows the sales, not the products.
    run: (sql, { orgId, year, limit }) => sql`
      SELECT p.name                                  AS product,
             p.list_price::float8                    AS list_price,
             coalesce(sum(sold.quantity), 0)::int    AS units_sold
      FROM public.products AS p
      LEFT JOIN (
        SELECT oi.product_id, oi.quantity
        FROM public.order_items AS oi
        JOIN public.orders AS o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
        WHERE oi.org_id = ${orgId}
          AND (${year}::int IS NULL OR extract(year FROM o.order_date) = ${year}::int)
      ) AS sold ON sold.product_id = p.product_id
      WHERE p.org_id = ${orgId}
      GROUP BY p.product_id, p.name, p.list_price
      ORDER BY units_sold, p.name
      LIMIT ${limit}` as Promise<Row[]>,
  },
  recent_orders: {
    description: "the most recent orders, newest first, with the customer, number of lines and order total",
    usesLimit: true,
    run: (sql, { orgId, year, limit }) => sql`
      SELECT o.order_id                                          AS order_id,
             o.order_date::text                                  AS order_date,
             cu.name                                             AS customer,
             count(*)::int                                       AS lines,
             round(sum(oi.quantity * oi.unit_price), 2)::float8  AS total
      FROM public.orders AS o
      JOIN public.customers   AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = ${orgId}
        AND (${year}::int IS NULL OR extract(year FROM o.order_date) = ${year}::int)
      GROUP BY o.order_id, o.order_date, cu.name
      ORDER BY o.order_date DESC, o.order_id DESC
      LIMIT ${limit}` as Promise<Row[]>,
  },
};

// ---------------------------------------------------------------------------
// get_sales_summary (also behind three of the business questions above)

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

// A date range, either end optional. Dates are "YYYY-MM-DD"; both ends count.
export interface DateRange {
  from: string | null;
  to: string | null;
}

// A year as a date range, so the business questions can reuse the summary.
function yearRange(year: number | null): DateRange {
  return year === null ? { from: null, to: null } : { from: `${year}-01-01`, to: `${year}-12-31` };
}

// Months are few, so they all come back (up to ten years of them); the limit
// applies to the product and customer rankings.
const MAX_MONTHS = 120;

// Revenue, orders and units for the company's sales, one row per month,
// product or customer. Months are oldest first; products and customers are
// ranked by revenue. The same order and line filters as every other query.
export async function salesSummary(
  sql: Tx,
  orgId: string,
  { groupBy, from, to, limit }: { groupBy: SummaryGroup } & DateRange & { limit: number },
): Promise<Row[]> {
  switch (groupBy) {
    case "month":
      return (await sql`
        SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM')   AS month,
               count(DISTINCT o.order_id)::int                         AS orders,
               sum(oi.quantity)::int                                   AS units_sold,
               round(sum(oi.quantity * oi.unit_price), 2)::float8      AS revenue
        FROM public.orders AS o
        JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = ${orgId}
          AND (${from}::date IS NULL OR o.order_date >= ${from}::date)
          AND (${to}::date IS NULL OR o.order_date <= ${to}::date)
        GROUP BY 1
        ORDER BY 1
        LIMIT ${MAX_MONTHS}`) as Row[];
    case "product":
      return (await sql`
        SELECT p.name                                             AS product,
               c.name                                             AS category,
               count(DISTINCT o.order_id)::int                    AS orders,
               sum(oi.quantity)::int                              AS units_sold,
               round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
        FROM public.order_items AS oi
        JOIN public.orders     AS o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
        JOIN public.products   AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
        JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
        WHERE oi.org_id = ${orgId}
          AND (${from}::date IS NULL OR o.order_date >= ${from}::date)
          AND (${to}::date IS NULL OR o.order_date <= ${to}::date)
        GROUP BY p.product_id, p.name, c.name
        ORDER BY revenue DESC, p.name
        LIMIT ${limit}`) as Row[];
    case "customer":
      return (await sql`
        SELECT cu.name                                            AS customer,
               cu.email                                           AS email,
               cu.city                                            AS city,
               count(DISTINCT o.order_id)::int                    AS orders,
               sum(oi.quantity)::int                              AS units_sold,
               round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
        FROM public.orders AS o
        JOIN public.customers   AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
        JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = ${orgId}
          AND (${from}::date IS NULL OR o.order_date >= ${from}::date)
          AND (${to}::date IS NULL OR o.order_date <= ${to}::date)
        GROUP BY cu.customer_id, cu.name, cu.email, cu.city
        ORDER BY revenue DESC, cu.name
        LIMIT ${limit}`) as Row[];
  }
}

// The whole range in one row, so a summary can say "out of how much".
export async function salesTotals(sql: Tx, orgId: string, { from, to }: DateRange): Promise<Row> {
  const [row] = await sql`
    SELECT count(DISTINCT o.order_id)::int                         AS orders,
           coalesce(sum(oi.quantity), 0)::int                      AS units_sold,
           coalesce(round(sum(oi.quantity * oi.unit_price), 2), 0)::float8 AS revenue
    FROM public.orders AS o
    JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = ${orgId}
      AND (${from}::date IS NULL OR o.order_date >= ${from}::date)
      AND (${to}::date IS NULL OR o.order_date <= ${to}::date)`;
  return (row ?? { orders: 0, units_sold: 0, revenue: 0 }) as Row;
}

// ---------------------------------------------------------------------------
// list_orders

export interface OrderFilters extends DateRange {
  customerEmail: string | null;
  product: string | null;
}

// Where the previous page stopped: its last order. Orders are listed newest
// first, by (order_date, order_id), so the next page is simply "orders that
// come after this one in that order". Unlike "skip the first 50" (OFFSET), it
// stays right when a new order arrives between two pages, and it doesn't get
// slower deep into the list.
interface Cursor {
  date: string; // YYYY-MM-DD
  orderId: string; // SO-1234
}

// The cursor the model sees is opaque: base64url of a tiny JSON object. The
// model passes it back unchanged; it can't usefully edit it.
export function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify({ d: cursor.date, o: cursor.orderId }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// Returns null for anything that isn't a cursor we made, so the tool can say so.
export function decodeCursor(text: string): Cursor | null {
  try {
    const json = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    const value = JSON.parse(json) as { d?: unknown; o?: unknown };
    if (typeof value.d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.d)) return null;
    if (typeof value.o !== "string" || !/^SO-\d{1,9}$/.test(value.o)) return null;
    return { date: value.d, orderId: value.o };
  } catch {
    return null;
  }
}

export interface OrderPage {
  orders: Row[];
  nextCursor: string | null;
}

// One page of the company's orders, newest first, with each order's customer,
// products (quantity and name, e.g. "2 x Desk lamp, 1 x Notebook A5"), number
// of lines and total. The products are one short text per order, so "what did
// Sara order?" is answered from one call and the result stays small. Asks for one row more than the page size: if it
// comes back, there's a next page, and the cursor points after the last order
// shown.
export async function listOrders(
  sql: Tx,
  orgId: string,
  filters: OrderFilters,
  limit: number,
  after: Cursor | null,
): Promise<OrderPage> {
  const { from, to, customerEmail, product } = filters;
  const rows = (await sql`
    SELECT o.order_id                                          AS order_id,
           o.order_date::text                                  AS order_date,
           cu.name                                             AS customer,
           cu.email                                            AS email,
           string_agg(oi.quantity || ' x ' || pr.name, ', ' ORDER BY pr.name) AS products,
           count(oi.product_id)::int                           AS lines,
           round(sum(oi.quantity * oi.unit_price), 2)::float8  AS total
    FROM public.orders AS o
    JOIN public.customers   AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    JOIN public.products    AS pr ON pr.org_id = oi.org_id AND pr.product_id = oi.product_id
    WHERE o.org_id = ${orgId}
      AND (${from}::date IS NULL OR o.order_date >= ${from}::date)
      AND (${to}::date IS NULL OR o.order_date <= ${to}::date)
      AND (${customerEmail}::text IS NULL OR lower(cu.email) = lower(${customerEmail}::text))
      AND (${product}::text IS NULL OR EXISTS (
            SELECT 1
            FROM public.order_items AS f
            JOIN public.products AS p ON p.org_id = f.org_id AND p.product_id = f.product_id
            WHERE f.org_id = o.org_id AND f.order_id = o.order_id
              AND lower(p.name) = lower(${product}::text)))
      -- The cursor: only orders that come after the last one already shown.
      AND (${after?.date ?? null}::date IS NULL
           OR (o.order_date, o.order_id) < (${after?.date ?? null}::date, ${after?.orderId ?? null}::text))
    GROUP BY o.order_id, o.order_date, cu.name, cu.email
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT ${limit + 1}`) as Row[];

  const hasMore = rows.length > limit;
  const orders = hasMore ? rows.slice(0, limit) : rows;
  const last = orders.at(-1);
  return {
    orders,
    nextCursor:
      hasMore && last ? encodeCursor({ date: String(last.order_date), orderId: String(last.order_id) }) : null,
  };
}

// ---------------------------------------------------------------------------
// create_order: the first tool that writes

export interface NewOrderLine {
  product: string; // the product's name, any case
  quantity: number;
}

export interface CreatedOrder {
  order_id: string;
  order_date: string;
  customer: string;
  email: string;
  lines: { product: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
}

// ---------------------------------------------------------------------------
// open_order_form: what the OrderForm widget's pickers need

// The most customers and products the form gets, so the tool result (and the
// widget) stays small. A company with more would need a search box: a later
// step, not this one.
export const ORDER_FORM_LIMIT = 100;

export interface OrderFormOptions {
  customers: { name: string; email: string }[];
  products: { name: string; price: number }[];
  // True when there were more than ORDER_FORM_LIMIT of either.
  moreCustomers: boolean;
  moreProducts: boolean;
}

// The company's customers (by name) and products (by name, with today's list
// price), filtered to the caller's company like every other query. One more
// row than the limit is read, only to know whether the list was cut.
export async function orderFormOptions(tx: Tx, orgId: string): Promise<OrderFormOptions> {
  const customers = await tx<{ name: string; email: string }[]>`
    SELECT name, email
    FROM public.customers
    WHERE org_id = ${orgId}
    ORDER BY name, email
    LIMIT ${ORDER_FORM_LIMIT + 1}`;
  const products = await tx<{ name: string; price: number }[]>`
    SELECT name, list_price::float8 AS price
    FROM public.products
    WHERE org_id = ${orgId}
    ORDER BY name
    LIMIT ${ORDER_FORM_LIMIT + 1}`;
  return {
    customers: customers.slice(0, ORDER_FORM_LIMIT).map(({ name, email }) => ({ name, email })),
    products: products.slice(0, ORDER_FORM_LIMIT).map(({ name, price }) => ({ name, price: Number(price) })),
    moreCustomers: customers.length > ORDER_FORM_LIMIT,
    moreProducts: products.length > ORDER_FORM_LIMIT,
  };
}

// A problem with the request itself (an unknown customer or product), as
// opposed to the database failing. The tool turns it into an error the model
// can fix; nothing has been written when it's thrown.
export class OrderRejected extends Error {}

// Creates one order with its lines. It runs inside the caller's forTenant
// transaction, so everything here is ONE transaction: if anything fails
// halfway (a product that doesn't exist, a constraint, the database going
// away), Postgres rolls the whole thing back and no half-order is left.
//
// Each line's unit_price is copied from the product's list_price at this
// moment: the "copy on purpose" from step 5, so a later price change never
// rewrites this sale.
//
// orderDate is null for a new sale (dated today). A bulk import (step 12)
// passes the date from the CSV instead, because imported orders are history.
export async function createOrder(
  tx: Tx,
  orgId: string,
  customerEmail: string,
  lines: NewOrderLine[],
  orderDate: string | null = null,
): Promise<CreatedOrder> {
  {
    // 1. The customer, in this company only.
    const [customer] = await tx<{ customer_id: number; name: string; email: string }[]>`
      SELECT customer_id, name, email
      FROM public.customers
      WHERE org_id = ${orgId} AND lower(email) = lower(${customerEmail})`;
    if (!customer) {
      throw new OrderRejected(
        `No customer with the email ${customerEmail}. Check the spelling, or use get_sales_summary ` +
          "grouped by customer to see your customers' emails. New customers can't be added from here yet.",
      );
    }

    // 2. Every product, in this company only, with today's price.
    const wanted = lines.map((line) => line.product.toLowerCase());
    const products = await tx<{ product_id: number; name: string; list_price: string }[]>`
      SELECT product_id, name, list_price::text AS list_price
      FROM public.products
      WHERE org_id = ${orgId} AND lower(name) = ANY(${wanted}::text[])`;
    const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));
    const missing = lines.filter((line) => !byName.has(line.product.toLowerCase())).map((line) => line.product);
    if (missing.length > 0) {
      throw new OrderRejected(
        `No product named ${missing.map((name) => `"${name}"`).join(", ")}. Use the exact product name; ` +
          "get_sales_summary grouped by product lists them.",
      );
    }

    // 3. The next order number for this company. The lock (released at
    // COMMIT) makes two orders created at the same moment take turns, so they
    // can't both read the same "highest number" and collide. It's one lock per
    // company: other companies' orders never wait for it.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`orders:${orgId}`}))`;
    const [next] = await tx<{ order_id: string; order_date: string }[]>`
      SELECT 'SO-' || (coalesce(max(substring(order_id FROM 4)::int), 1000) + 1) AS order_id,
             coalesce(${orderDate}::date, current_date)::text AS order_date
      FROM public.orders
      WHERE org_id = ${orgId}`;
    if (!next) throw new Error("Could not pick an order number");

    // 4. The order, then its lines. If a line fails, the order goes too.
    await tx`
      INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
      VALUES (${orgId}, ${next.order_id}, ${customer.customer_id}, ${next.order_date}::date)`;

    const created: CreatedOrder["lines"] = [];
    for (const line of lines) {
      const product = byName.get(line.product.toLowerCase())!;
      // The price is read from products inside the INSERT, in this same
      // transaction, so it's the list price at the moment of the sale.
      const [row] = await tx<{ unit_price: number; line_total: number }[]>`
        INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
        SELECT ${orgId}, ${next.order_id}, p.product_id, ${line.quantity}, p.list_price
        FROM public.products AS p
        WHERE p.org_id = ${orgId} AND p.product_id = ${product.product_id}
        RETURNING unit_price::float8 AS unit_price, round(quantity * unit_price, 2)::float8 AS line_total`;
      if (!row) throw new Error("A product disappeared while the order was being created");
      created.push({ product: product.name, quantity: line.quantity, ...row });
    }

    const total = Math.round(created.reduce((sum, line) => sum + line.line_total * 100, 0)) / 100;

    // 5. Its events (step 15), in this same transaction: order.created, and
    // sales.threshold_reached if this order took the month to the company's
    // target. If anything later fails, they roll back with the order; once
    // it commits, they are there to deliver (the transactional outbox). The
    // order lock taken in step 3 is still held, so event numbers can't race.
    await writeOrderEvents(tx, orgId, {
      order_id: next.order_id,
      order_date: next.order_date,
      customer: customer.name,
      total,
    });

    return {
      order_id: next.order_id,
      order_date: next.order_date,
      customer: customer.name,
      email: customer.email,
      lines: created,
      total,
    };
  }
}

// ---------------------------------------------------------------------------
// The draft order tools (step 11): read-only lookups. The draft itself lives
// in the user's UserState Durable Object; Neon only checks that its customer
// and products exist in the caller's company, and prices it.

// The customer with this email, in this company only, or null.
export async function findCustomer(
  tx: Tx,
  orgId: string,
  email: string,
): Promise<{ name: string; email: string } | null> {
  const [customer] = await tx<{ name: string; email: string }[]>`
    SELECT name, email
    FROM public.customers
    WHERE org_id = ${orgId} AND lower(email) = lower(${email})`;
  return customer ?? null;
}

// Today's list price for each product named (any case), in this company only.
// The map is keyed by lower-case name; a product that isn't there is missing.
export async function productPrices(
  tx: Tx,
  orgId: string,
  names: string[],
): Promise<Map<string, { name: string; price: number }>> {
  if (names.length === 0) return new Map();
  const rows = await tx<{ name: string; price: number }[]>`
    SELECT name, list_price::float8 AS price
    FROM public.products
    WHERE org_id = ${orgId} AND lower(name) = ANY(${names.map((name) => name.toLowerCase())}::text[])`;
  return new Map(rows.map((row) => [row.name.toLowerCase(), row]));
}

// ---------------------------------------------------------------------------
// compare_designs

export const COMPARISONS = [
  "customer_cities",
  "customer_names",
  "product_categories",
  "product_catalog",
  "total_revenue",
] as const;
export type Comparison = (typeof COMPARISONS)[number];

export interface ComparisonResult {
  comparison: Comparison;
  // What the flat spreadsheet (staging.flat_sales) says.
  flatDesign: Row[];
  // What the caller's normalized tables say.
  normalizedDesign: Row[];
  // The anomaly behind the difference, in plain words.
  anomaly: string;
  // Why the normalized design can't have that problem.
  why: string;
}

export const COMPARISON_DESCRIPTIONS: Record<Comparison, string> = {
  customer_cities: "customers whose city differs between rows of the spreadsheet (update anomaly)",
  customer_names: "customers whose name is spelled differently between rows (update anomaly)",
  product_categories: "products filed under more than one category (update anomaly)",
  product_catalog: "how many products each design knows about, and the cells that hold several products (first normal form)",
  total_revenue: "total revenue: the spreadsheet can't even add it up (first normal form)",
};

export async function compareDesigns(sql: Tx, orgId: string, comparison: Comparison): Promise<ComparisonResult> {
  switch (comparison) {
    case "customer_cities": {
      const flat = (await sql`
        SELECT customer_email AS email,
               string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities_in_spreadsheet,
               count(DISTINCT customer_city)::int AS different_cities
        FROM staging.flat_sales
        GROUP BY customer_email
        HAVING count(DISTINCT customer_city) > 1
        ORDER BY customer_email`) as Row[];
      const normalized = (await sql`
        SELECT email, city AS city_now
        FROM public.customers
        WHERE org_id = ${orgId} AND email = ANY(${flat.map((row) => String(row.email))}::text[])
        ORDER BY email`) as Row[];
      return {
        comparison,
        flatDesign: flat,
        normalizedDesign: normalized,
        anomaly:
          "Update anomaly: the spreadsheet copies a customer's city onto every order line, so when a customer " +
          "moves, every copy must be changed. One stale copy (order SO-1122 still says Lahore) left Sara Malik in two cities.",
        why:
          "In the normalized design the city is stored once, in customers, and orders point at the customer. " +
          "Moving a customer is one update of one row, and there is no second copy to forget.",
      };
    }
    case "customer_names": {
      const flat = (await sql`
        SELECT customer_email AS email,
               string_agg(DISTINCT customer_name, ', ' ORDER BY customer_name) AS names_in_spreadsheet,
               count(DISTINCT customer_name)::int AS different_names
        FROM staging.flat_sales
        GROUP BY customer_email
        HAVING count(DISTINCT customer_name) > 1
        ORDER BY customer_email`) as Row[];
      const normalized = (await sql`
        SELECT email, name AS name_now
        FROM public.customers
        WHERE org_id = ${orgId} AND email = ANY(${flat.map((row) => String(row.email))}::text[])
        ORDER BY email`) as Row[];
      return {
        comparison,
        flatDesign: flat,
        normalizedDesign: normalized,
        anomaly:
          "Update anomaly: the name is typed again on every row, so one row can be misspelled ('Omer' instead of 'Omar').",
        why: "The normalized design stores each customer's name once, in customers, so there is nothing to misspell twice.",
      };
    }
    case "product_categories": {
      const flat = (await sql`
        SELECT product_name AS product,
               string_agg(DISTINCT product_category, ', ' ORDER BY product_category) AS categories_in_spreadsheet,
               count(DISTINCT product_category)::int AS different_categories
        FROM staging.flat_sales
        GROUP BY product_name
        HAVING count(DISTINCT product_category) > 1
        ORDER BY product_name`) as Row[];
      const normalized = (await sql`
        SELECT p.name AS product, c.name AS category_now
        FROM public.products AS p
        JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
        WHERE p.org_id = ${orgId} AND p.name = ANY(${flat.map((row) => String(row.product))}::text[])
        ORDER BY p.name`) as Row[];
      return {
        comparison,
        flatDesign: flat,
        normalizedDesign: normalized,
        anomaly: "Update anomaly: the category is copied onto every sale, and one row files the desk lamp under Office.",
        why:
          "A normalized product has exactly one category, and it must be a row in categories, so a product can't be in " +
          "two categories or in one that doesn't exist.",
      };
    }
    case "product_catalog": {
      const flat = (await sql`
        SELECT count(DISTINCT product_name)::int AS distinct_product_cells,
               count(DISTINCT product_name) FILTER (WHERE product_name LIKE '%,%')::int AS cells_with_several_products,
               string_agg(DISTINCT product_name, ' | ') FILTER (WHERE product_name LIKE '%,%') AS examples
        FROM staging.flat_sales`) as Row[];
      const normalized = (await sql`
        SELECT count(*)::int AS products
        FROM public.products
        WHERE org_id = ${orgId}`) as Row[];
      return {
        comparison,
        flatDesign: flat,
        normalizedDesign: normalized,
        anomaly:
          "First normal form is broken: some cells hold several products ('Notebook A5, Gel pen (10-pack)'), so " +
          "counting distinct product names counts those lists as extra products, and the spreadsheet can't say how many products it sells.",
        why:
          "In first normal form every cell holds one value, so each product is one row in products and can be counted, " +
          "sorted and joined.",
      };
    }
    case "total_revenue": {
      // The spreadsheet can't compute it at all: some price cells are lists.
      // This query is EXPECTED to fail. Inside a transaction, a failed
      // statement would abort everything after it, so it runs in a savepoint:
      // a mark inside the transaction that only this query is rolled back to.
      let flatError: string | null = null;
      let flatRevenue: number | null = null;
      try {
        const [row] = await sql.savepoint(
          (sp) => sp`SELECT sum(unit_price::numeric * quantity::integer)::float8 AS revenue FROM staging.flat_sales`,
        );
        flatRevenue = Number(row?.revenue);
      } catch (error) {
        flatError = error instanceof Error ? error.message : String(error);
      }
      // Skipping the unreadable rows gives an answer, but a wrong one.
      const [partial] = await sql`
        SELECT round(sum(unit_price::numeric * quantity::integer), 2)::float8 AS revenue_without_unreadable_rows,
               count(*) FILTER (WHERE unit_price LIKE '%,%')::int              AS unreadable_rows
        FROM staging.flat_sales
        WHERE unit_price NOT LIKE '%,%'`;
      const normalized = (await sql`
        SELECT round(sum(quantity * unit_price), 2)::float8 AS revenue
        FROM public.order_items
        WHERE org_id = ${orgId}`) as Row[];
      return {
        comparison,
        flatDesign: [
          {
            revenue: flatRevenue,
            error: flatError,
            revenue_without_unreadable_rows: Number(partial?.revenue_without_unreadable_rows ?? 0),
          },
        ],
        normalizedDesign: normalized,
        anomaly:
          "First normal form is broken: a few price cells hold lists ('4.50, 6.00'), so summing the spreadsheet fails. " +
          "Skipping those rows gives a number, but it silently leaves out real sales.",
        why: "In the normalized design every price is one number on one order line, so the total includes every sale.",
      };
    }
  }
}
