// A tiny stand-in for Claude or ChatGPT, to look at a widget in an ordinary
// browser while building it (`npm run preview:widgets`, then open
// dist/preview/index.html?widget=orders-table (or sales-chart, order-form,
// task-status or dashboard; &end=cancelled shows a cancelled report;
// &widget=sales-chart&forecast=1 shows a forecast),
// add &theme=dark for dark mode; for the chart, &group=product or customer).
//
// It does what a real host does, with the standard AppBridge from
// @modelcontextprotocol/ext-apps: puts the built widget in a sandboxed iframe
// (scripts only, like the hosts), completes the MCP Apps handshake, sends the
// tool's input and result, and answers the widget's tool calls. The data is
// made up here; no server or database is involved. Real hosts are tested at
// deploy (prompt 7).
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import dashboardPage from "../../dist/widgets/dashboard.html?raw";
import orderForm from "../../dist/widgets/order-form.html?raw";
import ordersTable from "../../dist/widgets/orders-table.html?raw";
import salesChart from "../../dist/widgets/sales-chart.html?raw";
import taskStatus from "../../dist/widgets/task-status.html?raw";

interface Sample {
  html: string;
  tool: string;
  input: Record<string, unknown>;
  result: { text: string; data: Record<string, unknown> };
  // What the host answers when the widget calls a tool.
  onCall: (
    name: string,
    args: Record<string, unknown>,
  ) => { text: string; data: Record<string, unknown> } | { error: string } | null;
}

const customers = ["Sara Malik", "Chen Wei", "Hina Raza", "Lukas Schmidt", "Ayesha Khan", "Omar Farooq"];
const orders = Array.from({ length: 25 }, (_, index) => ({
  order_id: `SO-${1160 - index}`,
  order_date: `2025-12-${String(28 - index).padStart(2, "0")}`,
  customer: customers[index % customers.length]!,
  email: "made.up@example.com",
  products: ["2 x Desk lamp", "1 x Desk lamp, 3 x Notebook A5", "1 x Laptop stand, 2 x Notebook A5, 1 x Stapler"][index % 3]!,
  lines: (index % 3) + 1,
  total: Math.round((20 + ((index * 37) % 240) + index / 3) * 100) / 100,
}));
const page = (start: number) => ({
  orders: orders.slice(start, start + 10),
  nextCursor: start + 10 < orders.length ? `preview.${start + 10}` : null,
});

const params = new URLSearchParams(location.search);

// get_sales_summary's three groupings, made up.
const group = (["month", "product", "customer"] as const).find((g) => g === params.get("group")) ?? "month";
const summaryRows = {
  month: ["2025-07", "2025-08", "2025-09", "2025-10", "2025-11", "2025-12"].map((month, index) => ({
    month,
    orders: 18 + index * 3,
    units_sold: 60 + ((index * 23) % 50),
    revenue: [4210.5, 3890, 5120.25, 6045.8, 5530, 7210.4][index]!,
  })),
  product: ["Ergonomic chair", "Standing desk", "Desk lamp", "Monitor arm", "Cable tray", "Footrest"].map((product, index) => ({
    product,
    category: index < 2 ? "Furniture" : "Accessories",
    orders: 40 - index * 5,
    units_sold: 52 - index * 6,
    revenue: [12480, 9350.5, 3120.75, 2640, 980.4, 615][index]!,
  })),
  customer: customers.map((customer, index) => ({
    customer,
    email: "made.up@example.com",
    city: ["Karachi", "Lahore", "Berlin", "Munich", "Islamabad", "Dubai"][index]!,
    orders: 14 - index * 2,
    units_sold: 40 - index * 5,
    revenue: [6890, 5420.3, 4100, 2950.75, 1780, 640.2][index]!,
  })),
};
const summary = {
  group_by: group,
  rows: summaryRows[group],
  totals: { orders: 105, units_sold: 432, revenue: summaryRows[group].reduce((sum, row) => sum + row.revenue, 0) },
};

// open_order_form, made up; the prices the form shows.
const formOptions = {
  customers: customers.map((name) => ({ name, email: `${name.toLowerCase().replace(" ", ".")}@example.com` })),
  products: [
    { name: "Cable tray", price: 24.5 },
    { name: "Desk lamp", price: 39.99 },
    { name: "Ergonomic chair", price: 249 },
    { name: "Footrest", price: 29 },
    { name: "Monitor arm", price: 89.9 },
  ],
  moreCustomers: false,
  moreProducts: false,
};
let nextOrder = 1161;

// get_report_status, made up: each call the widget makes reads one more page,
// then the report is saved and waits for approval (or, with &end=cancelled,
// it's cancelled halfway).
const reportId = "3f2b8c1e-0000-4000-8000-000000000001";
let reportPage = 0;
const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function reportStatus(): Record<string, unknown> {
  const base = { report_id: reportId, year: 2024, years: 2, planned_orders: 340, run_status: "running", started_by_you: true, error: null, summary: null };
  if (params.get("end") === "cancelled" && reportPage >= 2) {
    return { ...base, status: "cancelled", current_step: "cancelled", run_status: "terminated", finished: true, error: "cancelled by the person who started it" };
  }
  if (reportPage < 4) return { ...base, status: "building", current_step: `reading orders, page ${reportPage + 1} of about 4`, finished: false };
  return {
    ...base,
    status: "awaiting_approval",
    current_step: "saved: waiting for an admin to approve",
    run_status: "waiting",
    finished: true,
    summary: {
      currency: "USD",
      revenue: 61234.5,
      orders: 340,
      units: 1288,
      best_month: { month: "November 2025", revenue: 4210.5 },
      top_products: [
        { name: "Ergonomic chair", units: 120, revenue: 29880 },
        { name: "Standing desk", units: 41, revenue: 15990 },
        { name: "Desk lamp", units: 210, revenue: 8397.9 },
      ],
      top_customers: [
        { name: "Sara Malik", orders: 31, revenue: 7120 },
        { name: "Chen Wei", orders: 24, revenue: 5480.25 },
        { name: "Hina Raza", orders: 19, revenue: 4410 },
      ],
      months: Array.from({ length: 24 }, (_, index) => ({
        label: `${monthNames[index % 12]} ${2024 + Math.floor(index / 12)}`,
        orders: 10 + ((index * 7) % 9),
        revenue: Math.round((1800 + ((index * 431) % 2400)) * 100) / 100,
      })),
    },
  };
}

// get_sales_forecast's result (step 19): six actual months, three estimates.
const forecast = {
  kind: "forecast",
  currency: "USD",
  history: ["2025-07", "2025-08", "2025-09", "2025-10", "2025-11", "2025-12"].map((month, i) => ({ month, revenue: 4000 + i * 520 + (i % 2) * 300 })),
  forecast: ["2026-01", "2026-02", "2026-03"].map((month, i) => ({ month, revenue: 7300 + i * 540, estimate: true })),
  trend_per_month: 540,
};

// show_dashboard's result (step 19), for whichever period the buttons ask for.
const PERIOD_LABELS: Record<string, [string, string, string, string]> = {
  this_month: ["December 2025", "2025-12-01", "2025-12-31", "November 2025"],
  last_month: ["November 2025", "2025-11-01", "2025-11-30", "October 2025"],
  this_quarter: ["Q4 2025", "2025-10-01", "2025-12-31", "Q3 2025"],
  last_quarter: ["Q3 2025", "2025-07-01", "2025-09-30", "Q2 2025"],
  this_year: ["2025", "2025-01-01", "2025-12-31", "2024"],
  last_year: ["2024", "2024-01-01", "2024-12-31", "2023"],
};
function dashboard(period: string) {
  const [label, from, to, previous] = PERIOD_LABELS[period] ?? PERIOD_LABELS.last_quarter!;
  const scale = period.includes("year") ? 4 : period.includes("quarter") ? 1 : 0.35;
  return {
    title: "Last quarter at a glance",
    period: { label, from, to, previous_label: previous },
    currency: "USD",
    panels: [
      {
        kind: "kpis",
        title: `${label} against ${previous}`,
        current: { revenue: Math.round(16100 * scale), orders: Math.round(52 * scale), units: Math.round(210 * scale), average_order: 309.62 },
        previous: { revenue: Math.round(14320 * scale), orders: Math.round(55 * scale), units: Math.round(190 * scale), average_order: 260.36 },
        previous_label: previous,
      },
      {
        kind: "ranking",
        title: `Top 5 products, ${label}`,
        by: "product",
        rows: ["Ergonomic chair", "Standing desk", "Desk lamp", "Laptop stand", "Notebook A5"].map((name, i) => ({
          name,
          revenue: Math.round((5200 - i * 900) * scale),
          orders: 20 - i * 3,
          units: 30 - i * 4,
        })),
      },
      { kind: "draft", title: "Your draft order", customer: "Sara Malik", lines: [{ product: "Desk lamp", quantity: 2 }], last_submitted_order: null, note: null },
      {
        kind: "imports",
        title: "Your latest imports",
        imports: [{ import_id: "a1", started: "2025-12-28 09:14", status: "finished", total_rows: 40, done: 38, failed: 2 }],
      },
    ],
  };
}

const SAMPLES: Record<string, Sample> = {
  dashboard: {
    html: dashboardPage,
    tool: "show_dashboard",
    input: { title: "Last quarter at a glance", period: "last_quarter", panels: [{ kind: "kpis" }] },
    result: { text: "Dashboard (made-up preview data).", data: dashboard("last_quarter") },
    // The period buttons call show_dashboard again with a new period.
    onCall: (name, args) => (name === "show_dashboard" ? { text: "Dashboard (made-up preview data).", data: dashboard(String(args.period)) } : null),
  },
  "orders-table": {
    html: ordersTable,
    tool: "list_orders",
    input: { limit: 10 },
    result: { text: "10 order(s), newest first (made-up preview data).", data: page(0) },
    onCall: (name, args) =>
      name === "list_orders" && typeof args.cursor === "string"
        ? { text: "the next page (made-up preview data)", data: page(Number(args.cursor.split(".")[1])) }
        : null,
  },
  "sales-chart": {
    html: salesChart,
    tool: params.get("forecast") === "1" ? "get_sales_forecast" : "get_sales_summary",
    input: params.get("forecast") === "1" ? { months: 3 } : { group_by: group },
    result:
      params.get("forecast") === "1"
        ? { text: "ESTIMATE (made-up preview data).", data: forecast }
        : { text: `Sales by ${group} (made-up preview data).`, data: summary },
    // The chart calls no tools.
    onCall: () => null,
  },
  "task-status": {
    html: taskStatus,
    tool: "get_report_status",
    input: { report_id: reportId },
    result: { text: "Report building (made-up preview data).", data: reportStatus() },
    // The widget asks again while the report builds: one more page each time.
    onCall: (name) => {
      if (name !== "get_report_status") return null;
      reportPage += 1;
      return { text: "Report status (made-up preview data).", data: reportStatus() };
    },
  },
  "order-form": {
    html: orderForm,
    tool: "open_order_form",
    input: {},
    result: { text: "Order form (made-up preview data).", data: formOptions },
    // create_order, as the server would answer it: an unknown customer is
    // refused (try ?widget=order-form&fail=1 to see the error state).
    onCall: (name, args) => {
      if (name !== "create_order") return null;
      const lines = args.lines as { product: string; quantity: number }[];
      if (params.get("fail") === "1") return { error: `No customer with the email ${String(args.customer_email)}.` };
      const priced = lines.map((line) => {
        const unit = formOptions.products.find((product) => product.name === line.product)?.price ?? 0;
        return { ...line, unit_price: unit, line_total: Math.round(unit * line.quantity * 100) / 100 };
      });
      const customer = formOptions.customers.find((c) => c.email === args.customer_email);
      return {
        text: "Created order (made-up preview data).",
        data: {
          order_id: `SO-${nextOrder++}`,
          order_date: "2025-12-29",
          customer: customer?.name ?? "?",
          email: String(args.customer_email),
          lines: priced,
          total: Math.round(priced.reduce((sum, line) => sum + line.line_total, 0) * 100) / 100,
        },
      };
    },
  },
};

const widgetName = params.get("widget") ?? "orders-table";
const theme = params.get("theme") === "dark" ? "dark" : "light";
const sample = SAMPLES[widgetName];
const log = (line: string) => (document.getElementById("log")!.textContent += `${line}\n`);

if (theme === "dark") document.body.classList.add("dark");
document.getElementById("title")!.textContent = `Preview host: ${widgetName}, ${theme} theme`;

if (!sample) {
  log(`No sample for "${widgetName}". Known: ${Object.keys(SAMPLES).join(", ")}`);
} else {
  const iframe = document.getElementById("widget") as HTMLIFrameElement;
  iframe.srcdoc = sample.html;
  iframe.addEventListener("load", async () => {
    const bridge = new AppBridge(
      null,
      { name: "Preview host", version: "1.0.0" },
      { serverTools: {}, message: { text: {} } },
      { hostContext: { theme } },
    );
    bridge.oncalltool = async (call) => {
      log(`widget called ${call.name} ${JSON.stringify(call.arguments)}`);
      const answer = sample.onCall(call.name, call.arguments ?? {});
      if (!answer) return { isError: true, content: [{ type: "text", text: `The preview host doesn't answer ${call.name}.` }] };
      if ("error" in answer) return { isError: true, content: [{ type: "text", text: answer.error }] };
      return { content: [{ type: "text", text: answer.text }], structuredContent: answer.data };
    };
    // What a widget adds to the chat (app.sendMessage): logged here.
    bridge.onmessage = async ({ content }) => {
      log(`widget sent a chat message: ${content.map((part) => ("text" in part ? part.text : `[${part.type}]`)).join(" ")}`);
      return {};
    };
    // What the dashboard tells the model after a period switch (step 19).
    bridge.onupdatemodelcontext = async ({ content }) => {
      log(`model context: ${(content ?? []).map((part) => ("text" in part ? part.text : part.type)).join(" ")}`);
      return {};
    };
    bridge.onsizechange = ({ height }) => {
      if (height) iframe.style.height = `${height}px`;
    };
    bridge.oninitialized = async () => {
      log("widget connected");
      await bridge.sendToolInput({ arguments: sample.input });
      await bridge.sendToolResult({
        content: [{ type: "text", text: sample.result.text }],
        structuredContent: sample.result.data,
      });
      log(`sent ${sample.tool}'s input and result`);
    };
    await bridge.connect(new PostMessageTransport(iframe.contentWindow!, iframe.contentWindow!));
  });
}
