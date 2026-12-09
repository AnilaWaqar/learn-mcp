import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { safeErrorFields, toolError, withDatabase } from "./errors";
import { announceEvents } from "./event-delivery";
import { tenantEnvelope, type TenantContext } from "./tenant";
import type { TenantRunner } from "./tenant-db";
import { WIDGETS } from "./widgets";
import {
  BUSINESS_QUESTIONS,
  COMPARISONS,
  COMPARISON_DESCRIPTIONS,
  QUESTIONS,
  SALES_TABLES,
  ORDER_FORM_LIMIT,
  OrderRejected,
  SUMMARY_GROUPS,
  compareDesigns,
  createOrder,
  decodeCursor,
  describeSchema,
  listOrders,
  orderFormOptions,
  salesSummary,
  salesTotals,
} from "./sales";

// Read-only tools over the company's sales data. None of them accepts SQL:
// the model chooses from fixed lists (a table, a named question, a grouping)
// or sends a few checked values (a date, an email, a product name), and
// src/sales.ts holds the SQL behind each one, with every value sent as a
// parameter. Every query is filtered to the caller's company (tenant.orgId,
// from the verified token).
//
// Tool names, descriptions and schemas are prompts: the model reads them to
// decide which tool to use and what to send.

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

// A row of results: column name to value.
const resultRow = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]));

// Dates the model may send: a real calendar date as YYYY-MM-DD.
const isoDate = (what: string) =>
  z.iso
    .date({ error: `${what} must be a date written as YYYY-MM-DD, e.g. 2025-03-31.` })
    .max(10, `${what} must be a date written as YYYY-MM-DD, e.g. 2025-03-31.`)
    .describe(`${what}, as YYYY-MM-DD. Leave it out for no limit.`);

// An optional date range; both ends count. A range that ends before it starts is refused.
const dateRange = {
  from: isoDate("The first day to include").optional(),
  to: isoDate("The last day to include").optional(),
};
function checkRange({ from, to }: { from?: string | undefined; to?: string | undefined }): boolean {
  return !from || !to || from <= to;
}
const RANGE_ERROR = { error: "from must be on or before to.", path: ["from"] };

const NO_DATA_HINT =
  "Your company has no sales data yet. Ask whoever runs this server to load the sample data into your company " +
  "(npm run db:seed in the server project).";

// A list_orders cursor belongs to the person and company that got it (book
// lesson 18.12, rule 4). The cursor the model sees is "<owner>.<position>":
// the owner part is a short hash of the company and user, so a cursor from
// another connection is refused instead of quietly paging through the
// caller's own orders. It's a label, not a secret: row-level security would
// still keep another company's rows out even if someone forged it.
async function cursorOwner(tenant: Pick<TenantContext, "orgId" | "userId">): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${tenant.orgId}:${tenant.userId}`));
  return Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function registerSalesTools(server: McpServer, inTenant: TenantRunner, tenant: TenantContext): void {
  // Every tool runs its queries through inTenant: one transaction in the
  // company's own database (shared or dedicated, picked by the tenant router)
  // with the company set, so row-level security shows only that company's rows.

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the company's sales database: its tables (categories, products, customers, orders, order_items), " +
        "each column with its type and meaning, the primary key, foreign keys, unique and check constraints, and how " +
        "many rows your company has in each table. Use this to explain how the data is organized or how tables " +
        "relate, or before answering a question about the design. It doesn't return the data itself: use " +
        "answer_business_question for that.",
      inputSchema: z.strictObject({
        table: z
          .enum(SALES_TABLES, { error: `table must be one of: ${SALES_TABLES.join(", ")}.` })
          .optional()
          .describe("Describe only this table. Leave it out to describe all five."),
      }),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            name: z.string(),
            description: z.string(),
            rowsInYourCompany: z.number().int(),
            columns: z.array(
              z.object({ name: z.string(), type: z.string(), required: z.boolean(), description: z.string() }),
            ),
            primaryKey: z.string(),
            foreignKeys: z.array(z.string()),
            unique: z.array(z.string()),
            checks: z.array(z.string()),
          }),
        ),
      }),
      annotations: { title: "Describe the sales database", ...READ_ONLY },
    },
    async ({ table }) =>
      withDatabase("describe_schema", "Try again in a moment.", async () => {
        const tables = await inTenant((tx) => describeSchema(tx, tenant.orgId, table));
        // Everything the model needs goes in the text, not only in
        // structuredContent: some clients (Claude among them) may show the
        // model only the text. Without the UNIQUE and CHECK lines here, Claude
        // once concluded that nothing stopped two customers sharing an email.
        const lines = tables.map((t) =>
          [
            `${t.name} (${t.rowsInYourCompany} rows in your company): ${t.description}`,
            `  columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.required ? " NOT NULL" : ""}`).join(", ")}`,
            `  ${t.primaryKey}`,
            ...t.foreignKeys.map((fk) => `  ${fk}`),
            ...t.unique.map((u) => `  ${u}`),
            ...t.checks.map((c) => `  ${c}`),
          ].join("\n"),
        );
        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
          structuredContent: { tables },
        };
      }),
  );

  const questionList = QUESTIONS.map((q) => `${q} (${BUSINESS_QUESTIONS[q].description})`).join("; ");

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answer one of ten common questions about the company's sales, from its own orders: " +
        `${questionList}. ` +
        "Pick the question that matches what the user asked. Optionally narrow it to one year, and for ranked lists " +
        "choose how many rows to return. Amounts are in the shop's currency. If none of the ten fits, say so rather " +
        "than forcing one. Three of the ten have a tool with a screen that shows the same numbers better: for revenue " +
        "by month, the best-selling products or the top customers, use get_sales_summary (a chart), and to see or " +
        "browse individual orders, use list_orders (a table). Use this tool for the others (categories, cities, " +
        "order sizes, weekdays, repeat customers, slow movers). For revenue by month, the best products or the top " +
        "customers in ONE year, still use get_sales_summary, with from and to set to that year.",
      inputSchema: z.strictObject({
        question: z
          .enum(QUESTIONS, { error: `question must be one of: ${QUESTIONS.join(", ")}.` })
          .describe("Which question to answer."),
        year: z
          .number({ error: "year must be a whole number, e.g. 2025." })
          .int("year must be a whole number, e.g. 2025.")
          .min(2000, "year must be 2000 or later.")
          .max(2100, "year must be 2100 or earlier.")
          .optional()
          .describe("Only count orders from this year, e.g. 2025. Leave it out for all years."),
        limit: z
          .number({ error: "limit must be a whole number from 1 to 50." })
          .int("limit must be a whole number from 1 to 50.")
          .min(1, "limit must be at least 1.")
          .max(50, "limit can be at most 50.")
          .default(10)
          .describe("For ranked lists (top products, best customers...), how many rows to return. Defaults to 10."),
      }),
      outputSchema: z.object({
        question: z.enum(QUESTIONS),
        about: z.string().describe("What the rows answer."),
        year: z.number().int().nullable(),
        rows: z.array(resultRow),
      }),
      annotations: { title: "Answer a business question", ...READ_ONLY },
    },
    async ({ question, year, limit }) =>
      withDatabase("answer_business_question", "Try again in a moment.", async () => {
        const definition = BUSINESS_QUESTIONS[question];
        const rows = await inTenant((tx) => definition.run(tx, { orgId: tenant.orgId, year: year ?? null, limit }));
        const period = year ? ` in ${year}` : "";
        const text =
          rows.length === 0
            ? year
              ? `No sales${period} for ${question}. Try without a year, or another year.`
              : NO_DATA_HINT
            : `${question}${period}: ${definition.description}.\n` +
              rows.map((row) => `- ${Object.values(row).join(" | ")}`).join("\n");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { question, about: definition.description, year: year ?? null, rows },
        };
      }),
  );

  const comparisonList = COMPARISONS.map((c) => `${c} (${COMPARISON_DESCRIPTIONS[c]})`).join("; ");

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized design",
      description:
        "Show why the database is normalized: ask the same question of the original flat sales spreadsheet " +
        "(one row per order line, with customer and product details copied onto every row) and of the company's " +
        "normalized tables, and report what differs and which anomaly causes it. Comparisons: " +
        `${comparisonList}. ` +
        "Use this when the user asks why the data is designed this way, why the old spreadsheet gave odd answers " +
        "(such as a customer in two cities), or what normalization fixes.",
      inputSchema: z.strictObject({
        comparison: z
          .enum(COMPARISONS, { error: `comparison must be one of: ${COMPARISONS.join(", ")}.` })
          .describe("Which comparison to run."),
      }),
      outputSchema: z.object({
        comparison: z.enum(COMPARISONS),
        flatDesign: z.array(resultRow).describe("What the flat spreadsheet says."),
        normalizedDesign: z.array(resultRow).describe("What your company's normalized tables say."),
        anomaly: z.string().describe("The problem in the spreadsheet design."),
        why: z.string().describe("Why the normalized design avoids it."),
      }),
      annotations: { title: "Compare designs", ...READ_ONLY },
    },
    async ({ comparison }) =>
      withDatabase("compare_designs", "Try again in a moment.", async () => {
        const result = await inTenant((tx) => compareDesigns(tx, tenant.orgId, comparison));
        const show = (rows: Record<string, unknown>[]) =>
          rows.length === 0 ? "  (no rows)" : rows.map((row) => `  - ${JSON.stringify(row)}`).join("\n");
        const text =
          `${comparison}: ${COMPARISON_DESCRIPTIONS[comparison]}\n` +
          `Flat spreadsheet:\n${show(result.flatDesign)}\n` +
          `Your normalized tables:\n${show(result.normalizedDesign)}\n` +
          `Anomaly: ${result.anomaly}\nWhy normalized avoids it: ${result.why}`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { ...result },
        };
      }),
  );

  // list_orders has a screen (MCP Apps): registerAppTool is registerTool plus
  // `_meta.ui.resourceUri`, which tells the host to show the OrdersTable
  // widget with this tool's result. The result itself is unchanged, text
  // included, so a host without widgets still gets the full answer.
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders (table)",
      description:
        "Show INDIVIDUAL orders, one row per order, newest first: each order's number, date, customer, products " +
        "(quantity and name), number of lines and total. In apps that show screens, the result appears as an interactive orders table the user can " +
        "sort and page through. Use this when the user wants to see, list, browse, find or check orders: 'show me " +
        "the latest orders', 'what did sara.malik@example.com order in March?', 'which orders included a Desk lamp?', " +
        "'did the order go through?'. Narrow it with a date range, a customer's email or a product's exact name. " +
        "Returns at most `limit` orders; if nextCursor isn't null, call again with that cursor (and the same " +
        "filters) for the next page. Don't use it for totals, trends or rankings (how much, which sold best, who " +
        "bought most): use get_sales_summary. Don't use it to place an order: use create_order or open_order_form.",
      _meta: { ui: { resourceUri: WIDGETS.ordersTable.uri } },
      inputSchema: z
        .strictObject({
          ...dateRange,
          customer_email: z
            .email({ error: "customer_email must be an email address, e.g. sara.malik@example.com." })
            .max(254, "customer_email can be at most 254 characters.")
            .optional()
            .describe("Only this customer's orders, by their email. Leave it out for every customer."),
          product: z
            .string({ error: "product must be a product's name, as text." })
            .trim()
            .min(1, "product can't be empty. Leave it out to include every product.")
            .max(120, "product can be at most 120 characters.")
            .optional()
            .describe("Only orders that include this product, by its exact name (case doesn't matter), e.g. 'Desk lamp'."),
          limit: z
            .number({ error: "limit must be a whole number from 1 to 50." })
            .int("limit must be a whole number from 1 to 50.")
            .min(1, "limit must be at least 1.")
            .max(50, "limit can be at most 50. Use nextCursor to page through more orders.")
            .default(20)
            .describe("How many orders per page, 1 to 50. Defaults to 20."),
          cursor: z
            .string()
            .max(200, "That cursor isn't one list_orders made. Leave cursor out to start from the newest order.")
            // "<owner>.<position>": 16 hex characters, a dot, then base64url.
            // A plain ASCII pattern, so every client's regex engine reads it.
            .regex(/^[0-9a-f]{16}\.[A-Za-z0-9_-]{1,180}$/, "That cursor isn't one list_orders made. Leave cursor out to start from the newest order.")
            .optional()
            .describe("The nextCursor from the previous page, to get the next one. Leave it out for the first page."),
        })
        .refine(checkRange, RANGE_ERROR),
      outputSchema: z.object({
        orders: z.array(resultRow),
        nextCursor: z
          .string()
          .nullable()
          .describe("Pass to list_orders to get the next page, or null if this is the last."),
      }),
      annotations: { title: "List orders (table)", ...READ_ONLY },
    },
    async ({ from, to, customer_email, product, limit, cursor }) => {
      const owner = await cursorOwner(tenant);
      const [cursorOwnerPart, position] = cursor?.includes(".") ? cursor.split(".", 2) : [null, cursor];
      const after = position ? decodeCursor(position) : null;
      if (cursor && !after) {
        return toolError("That cursor isn't one list_orders made. Call list_orders without a cursor to start again.");
      }
      if (cursor && cursorOwnerPart !== owner) {
        return toolError(
          "That cursor came from another connection (a different person or company), so it can't be used here. " +
            "Call list_orders without a cursor to start from the newest order.",
        );
      }
      return withDatabase("list_orders", "Try again in a moment.", async () => {
        const page = await inTenant((tx) =>
          listOrders(
            tx,
            tenant.orgId,
            { from: from ?? null, to: to ?? null, customerEmail: customer_email ?? null, product: product ?? null },
            limit,
            after,
          ),
        );
        // Seal the next page's cursor to this person and company.
        if (page.nextCursor) page.nextCursor = `${owner}.${page.nextCursor}`;
        const filtered = Boolean(from || to || customer_email || product);
        let text: string;
        if (page.orders.length > 0) {
          text =
            `${page.orders.length} order(s), newest first:\n` +
            page.orders
              .map((o) => `- ${o.order_id} on ${o.order_date}: ${o.customer}, ${o.products}, total ${o.total}`)
              .join("\n");
          // The cursor's VALUE goes in the text too: clients such as Claude
          // may show the model only the text, not structuredContent, and a
          // model that can't see the cursor can't ask for the next page.
          if (page.nextCursor) {
            text +=
              "\nMore orders exist. For the next page, call list_orders again with the same filters and " +
              `cursor: "${page.nextCursor}"`;
          }
        } else if (cursor) {
          text = "No more orders after this cursor.";
        } else if (filtered) {
          text =
            "No orders match these filters. Check the customer's email or the product's exact name " +
            "(get_sales_summary grouped by customer or product lists them).";
        } else {
          text = NO_DATA_HINT;
        }
        return { content: [{ type: "text" as const, text }], structuredContent: { ...page } };
      });
    },
  );

  // get_sales_summary has a screen too: the SalesChart widget, a bar chart of
  // the same rows. Its text answer is unchanged.
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Summarize sales (chart)",
      description:
        "TOTALS of the company's sales, grouped by month (oldest first), by product or by customer (both ranked by " +
        "revenue): orders, units sold and revenue for each, plus the totals for the whole range. In apps that show " +
        "screens, the result appears as a bar chart of revenue. Use this for totals, trends and rankings: 'how much " +
        "did we sell each month?' (month), 'how much did we sell each month in 2025?' (month, from 2025-01-01 to " +
        "2025-12-31), 'chart revenue over time' (month), 'which products sold best?' " +
        "(product), 'who are our top customers?' (customer). Optionally limit it to a date range. Don't use it to " +
        "see individual orders: use list_orders. For revenue by category or city, order sizes, weekdays, repeat " +
        "customers or slow movers, use answer_business_question.",
      _meta: { ui: { resourceUri: WIDGETS.salesChart.uri } },
      inputSchema: z
        .strictObject({
          group_by: z
            .enum(SUMMARY_GROUPS, { error: `group_by must be one of: ${SUMMARY_GROUPS.join(", ")}.` })
            .describe("Group the totals by month, product or customer."),
          ...dateRange,
          limit: z
            .number({ error: "limit must be a whole number from 1 to 50." })
            .int("limit must be a whole number from 1 to 50.")
            .min(1, "limit must be at least 1.")
            .max(50, "limit can be at most 50.")
            .default(10)
            .describe("For product and customer, how many to return (the top ones). Months all come back. Defaults to 10."),
        })
        .refine(checkRange, RANGE_ERROR),
      outputSchema: z.object({
        group_by: z.enum(SUMMARY_GROUPS),
        rows: z.array(resultRow),
        totals: resultRow.describe("Orders, units sold and revenue for the whole range."),
      }),
      annotations: { title: "Summarize sales (chart)", ...READ_ONLY },
    },
    async ({ group_by, from, to, limit }) =>
      withDatabase("get_sales_summary", "Try again in a moment.", async () => {
        const range = { from: from ?? null, to: to ?? null };
        // Both queries in one transaction: the rows and the totals see the same data.
        const { rows, totals } = await inTenant(async (tx) => ({
          rows: await salesSummary(tx, tenant.orgId, { groupBy: group_by, ...range, limit }),
          totals: await salesTotals(tx, tenant.orgId, range),
        }));
        const period = from || to ? ` (${from ?? "start"} to ${to ?? "today"})` : "";
        const text =
          rows.length === 0
            ? from || to
              ? `No sales${period}. Try a wider date range.`
              : NO_DATA_HINT
            : `Sales by ${group_by}${period}: ${totals.orders} orders, revenue ${totals.revenue}.\n` +
              rows.map((row) => `- ${Object.values(row).join(" | ")}`).join("\n");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { group_by, rows, totals },
        };
      }),
  );

  // open_order_form: the data behind the OrderForm widget (pick a customer,
  // add products, see the total, press Create order). It only READS: the
  // widget then calls create_order itself, through the host, so an order
  // made in the form goes through exactly the same tool and checks as one
  // the model makes.
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Open a form where the USER enters a new sales order themselves: it returns the company's customers (name " +
        `and email) and products (name and current list price), at most ${ORDER_FORM_LIMIT} of each. In apps that ` +
        "show screens, the user picks a customer, adds products with quantities, sees the total and presses Create " +
        "order, and the form calls create_order itself. Use this when the user wants to enter, build or fill in an " +
        "order, or asks for an order form, or wants to place an order but hasn't said for whom or what, or isn't sure " +
        "of the exact product names (the form lists every product with its price to pick from): 'open the order " +
        "form', 'I want to put in a new order', 'I need to enter an order but I'm not sure of the product names'. " +
        "When the user already " +
        "said the customer and the products, call create_order directly instead. It creates nothing on its own. " +
        "Don't use it to look up products (use find_products) or past orders (use list_orders).",
      _meta: { ui: { resourceUri: WIDGETS.orderForm.uri } },
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        customers: z.array(z.object({ name: z.string(), email: z.string() })),
        products: z.array(z.object({ name: z.string(), price: z.number() })),
        moreCustomers: z.boolean().describe(`True if the company has more than ${ORDER_FORM_LIMIT} customers.`),
        moreProducts: z.boolean().describe(`True if the company has more than ${ORDER_FORM_LIMIT} products.`),
      }),
      annotations: { title: "Open the order form", ...READ_ONLY },
    },
    async () =>
      withDatabase("open_order_form", "Try again in a moment.", async () => {
        const options = await inTenant((tx) => orderFormOptions(tx, tenant.orgId));
        // The text behind the screen: everything the form shows, so a host
        // without widgets (or the model) can still take the order in words.
        const text =
          options.customers.length === 0 || options.products.length === 0
            ? NO_DATA_HINT
            : [
                `Order form: ${options.customers.length} customer(s) and ${options.products.length} product(s) to ` +
                  "choose from. Ask the user which customer, products and quantities, then call create_order.",
                "Customers:",
                ...options.customers.map((c) => `- ${c.name} <${c.email}>`),
                ...(options.moreCustomers ? [`(only the first ${ORDER_FORM_LIMIT} customers shown)`] : []),
                "Products:",
                ...options.products.map((p) => `- ${p.name}: ${p.price}`),
                ...(options.moreProducts ? [`(only the first ${ORDER_FORM_LIMIT} products shown)`] : []),
              ].join("\n");
        return { content: [{ type: "text" as const, text }], structuredContent: { ...options } };
      }),
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for an existing customer, dated today: one line per product, with a quantity. " +
        "Each line is charged the product's current list price, and the order and all its lines are saved together " +
        "or not at all. Returns the new order number and total. Each call creates a NEW order, so call it once per " +
        "order the user asks for, and never retry after a success; if unsure whether it went through, check " +
        "list_orders for the customer first. Use exact customer emails and product names (get_sales_summary lists " +
        "them). Use this when the user has already said the customer and the products, e.g. 'order 2 Desk lamps for " +
        "sara.malik@example.com'; if they want to fill the order in themselves, or haven't said what to order, use " +
        "open_order_form instead. If the order's total will be at or above the company's large-sale threshold " +
        "(get_company_settings), tell the user before calling it that the company's sign-off steps apply (they're " +
        "in the company-playbook skill), and confirm they have the sign-off.",
      inputSchema: z.strictObject({
        customer_email: z
          .email({ error: "customer_email must be the customer's email address, e.g. sara.malik@example.com." })
          .max(254, "customer_email can be at most 254 characters.")
          .describe("The existing customer placing the order, by email."),
        lines: z
          .array(
            z.strictObject({
              product: z
                .string({ error: "Each line needs a product name, as text." })
                .trim()
                .min(1, "A product name can't be empty.")
                .max(120, "A product name can be at most 120 characters.")
                .describe("The product's exact name (case doesn't matter), e.g. 'Desk lamp'."),
              quantity: z
                .number({ error: "quantity must be a whole number from 1 to 1000." })
                .int("quantity must be a whole number from 1 to 1000.")
                .min(1, "quantity must be at least 1.")
                .max(1000, "quantity can be at most 1000. For more, ask the user to confirm and split the order.")
                .describe("How many, 1 to 1000."),
            }),
            { error: "lines must be a list of { product, quantity }." },
          )
          .min(1, "An order needs at least one line.")
          .max(20, "An order can have at most 20 lines. Split it into more than one order.")
          .refine(
            (lines) => new Set(lines.map((line) => line.product.toLowerCase())).size === lines.length,
            "Each product can appear only once: add up its quantities into one line.",
          )
          .describe("The products ordered, 1 to 20 lines, each product once."),
      }),
      outputSchema: z.object({
        order_id: z.string(),
        order_date: z.string(),
        customer: z.string(),
        email: z.string(),
        lines: z.array(
          z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() }),
        ),
        total: z.number(),
      }),
      annotations: {
        title: "Create an order",
        readOnlyHint: false,
        // It only adds an order; nothing existing is changed or removed.
        destructiveHint: false,
        // Not idempotent: calling it twice creates two orders.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer_email, lines }) => {
      try {
        const order = await inTenant((tx) => createOrder(tx, tenant.orgId, customer_email, lines));
        // The order and its events are committed: tell the events queue
        // (step 15). It returns at once, so a slow webhook subscriber never
        // holds up this call.
        await announceEvents(env.EVENTS, tenantEnvelope(tenant));
        const text =
          `Created order ${order.order_id} for ${order.customer} on ${order.order_date}, total ${order.total}:\n` +
          order.lines.map((l) => `- ${l.quantity} × ${l.product} at ${l.unit_price} = ${l.line_total}`).join("\n");
        return { content: [{ type: "text" as const, text }], structuredContent: { ...order } };
      } catch (error) {
        // A problem with the request: say exactly how to fix it. Nothing was written.
        if (error instanceof OrderRejected) return toolError(error.message);
        // Anything else is the database: a safe message, the details only in the logs.
        console.error("create_order: database error", safeErrorFields(error));
        return toolError(
          "The database couldn't create the order right now, and nothing was saved. " +
            "Use list_orders to check, then try again in a moment.",
          "database",
        );
      }
    },
  );
}
