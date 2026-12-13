// The MCP Apps widgets (book chapter 20): each one is a single, self-contained
// HTML file built from widgets/<name>/ by `npm run build:widgets`, imported
// here as text, and served as a ui:// resource. A tool points at one with
// `_meta.ui.resourceUri`; the host reads the resource and shows it in a
// sandboxed iframe in the chat, then passes the tool's result into it.
//
// Only standard MCP Apps APIs (registerAppResource from
// @modelcontextprotocol/ext-apps), nothing specific to Claude or ChatGPT. A
// host that doesn't show widgets ignores all of this and shows the tool's
// text, which every widget tool still returns in full.
//
// A widget is the same for every company: it's code, not data. The data only
// ever arrives in a tool result, which the server builds for the signed-in
// company alone.
import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
// Built by `npm run build:widgets` (dev, test and deploy run it first).
// Wrangler bundles .html files as text.
import dashboardHtml from "../dist/widgets/dashboard.html";
import myPlanHtml from "../dist/widgets/my-plan.html";
import orderFormHtml from "../dist/widgets/order-form.html";
import ordersTableHtml from "../dist/widgets/orders-table.html";
import salesChartHtml from "../dist/widgets/sales-chart.html";
import taskStatusHtml from "../dist/widgets/task-status.html";

// Each description says what the screen shows, which library part it's built
// from (widgets/_lib: KPI card, table, chart, form, report), when it's the
// right screen and which screen to pick instead when it isn't (step 19), so
// the model can choose between screens as well as between tools.
export const WIDGETS = {
  ordersTable: {
    uri: "ui://stockroom/orders-table.html",
    name: "Orders table",
    description:
      "TABLE screen, shown by list_orders: individual orders, one row per order (number, date, customer, products, " +
      "lines, total), sortable, with a Load more button for the next page. Pick it to see, check or browse orders, " +
      "for example one customer's orders or a week of orders. Not for totals, trends or rankings: use the Sales " +
      "chart (get_sales_summary) for those.",
    html: ordersTableHtml,
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart.html",
    name: "Sales chart",
    description:
      "KPI cards plus a CHART screen, shown by get_sales_summary: the range's revenue, orders and units, then a bar " +
      "chart of revenue by month (a trend), by product or by customer (a ranking), with a sentence and a table of " +
      "the same numbers. get_sales_forecast shows it too, with the forecast months as pale bars marked estimates. " +
      "Pick it for how much was sold, how sales moved, who and what sold best, or a forecast. Not for " +
      "individual orders (Orders table) or a saved year-end report (Report progress).",
    html: salesChartHtml,
  },
  orderForm: {
    uri: "ui://stockroom/order-form.html",
    name: "Order form",
    description:
      "FORM screen, shown by open_order_form: the user picks a customer, adds products and quantities, sees the " +
      "total and presses Create order, which calls create_order. Pick it when the user wants to enter an order " +
      "themselves or hasn't said the customer or products. Not when they already dictated the whole order: call " +
      "create_order directly.",
    html: orderFormHtml,
  },
  // Step 19: the screen the model composes.
  dashboard: {
    uri: "ui://stockroom/dashboard.html",
    name: "Sales dashboard",
    description:
      "DASHBOARD screen, shown by show_dashboard: 1 to 4 panels the model chose (KPI cards, charts, tables and " +
      "report status) on one screen, with buttons to switch the period. Pick it for an overview question that " +
      "needs more than one view, such as 'how did we do last quarter?' or a morning overview. Not for one chart or " +
      "one list of orders: use the Sales chart or Orders table.",
    html: dashboardHtml,
  },
  // Step 20: the company's plan and usage. No checkout inside it.
  myPlan: {
    uri: "ui://stockroom/my-plan.html",
    name: "My plan",
    description:
      "PLAN screen, shown by get_my_plan: the company's plan, this month's usage against its limits as KPI cards and " +
      "bars, when the counts reset and, for owners and admins, buttons that open Stripe Checkout in the browser. " +
      "Pick it for questions about the plan, usage, limits or billing. Not for sales numbers (Sales chart) and never " +
      "for taking card details: payment happens only on Stripe's page.",
    html: myPlanHtml,
  },
  // Step 14: the long-running report job's screen.
  taskStatus: {
    uri: "ui://stockroom/task-status.html",
    name: "Report progress",
    description:
      "REPORT screen, shown by get_report_status: a year-end sales report's status and progress (updating by " +
      "itself while it builds), then the finished report: totals, revenue by month and the top products and " +
      "customers. Pick it for a report that was already started, by its id. Not for sales totals right now: use " +
      "the Sales chart (get_sales_summary).",
    html: taskStatusHtml,
  },
} as const;

// Step 16 (R13): each widget is one self-contained file and talks to nothing
// but its host, so it asks for no outside domain at all: no fetch, no images,
// fonts or scripts from elsewhere, no frames. Declaring the empty lists says
// so explicitly instead of leaving it to each host's default.
export const WIDGET_CSP = { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] };

export function registerWidgets(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(server, widget.name, widget.uri, { description: widget.description }, async () => ({
      contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html, _meta: { ui: { csp: WIDGET_CSP } } }],
    }));
  }
}
