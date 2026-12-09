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
import orderFormHtml from "../dist/widgets/order-form.html";
import ordersTableHtml from "../dist/widgets/orders-table.html";
import salesChartHtml from "../dist/widgets/sales-chart.html";
import taskStatusHtml from "../dist/widgets/task-status.html";

export const WIDGETS = {
  ordersTable: {
    uri: "ui://stockroom/orders-table.html",
    name: "Orders table",
    description:
      "The screen for list_orders: individual orders as an interactive table, one row per order (number, date, " +
      "customer, lines, total), sortable, with a button that loads the next page. For seeing or browsing orders, " +
      "not totals.",
    html: ordersTableHtml,
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart.html",
    name: "Sales chart",
    description:
      "The screen for get_sales_summary: a bar chart of revenue by month (a trend), product or customer (a " +
      "ranking), with the totals, a summary in words and the numbers as a table. For totals and rankings, not " +
      "individual orders.",
    html: salesChartHtml,
  },
  orderForm: {
    uri: "ui://stockroom/order-form.html",
    name: "Order form",
    description:
      "The screen for open_order_form: a form where the user enters a new order themselves (pick a customer, add " +
      "products and quantities, see the total) and presses Create order, which calls create_order. For orders the " +
      "user fills in, not ones they already dictated.",
    html: orderFormHtml,
  },
  // Step 14: the long-running report job's screen.
  taskStatus: {
    uri: "ui://stockroom/task-status.html",
    name: "Report progress",
    description:
      "The screen for get_report_status: a year-end sales report's progress (its status, the step it's on and " +
      "how many pages it has read), updated by itself while it builds, then the finished report: totals, revenue " +
      "by month and the top products and customers. For a report already started, not for totals right now.",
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
