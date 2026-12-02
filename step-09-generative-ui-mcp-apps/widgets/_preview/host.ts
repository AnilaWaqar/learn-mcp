// A tiny stand-in for Claude or ChatGPT, to look at a widget in an ordinary
// browser while building it (`npm run preview:widgets`, then open
// dist/preview/index.html?widget=orders-table (or sales-chart, order-form),
// add &theme=dark for dark mode; for the chart, &group=product or customer).
//
// It does what a real host does, with the standard AppBridge from
// @modelcontextprotocol/ext-apps: puts the built widget in a sandboxed iframe
// (scripts only, like the hosts), completes the MCP Apps handshake, sends the
// tool's input and result, and answers the widget's tool calls. The data is
// made up here; no server or database is involved. Real hosts are tested at
// deploy (prompt 7).
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import orderForm from "../../dist/widgets/order-form.html?raw";
import ordersTable from "../../dist/widgets/orders-table.html?raw";
import salesChart from "../../dist/widgets/sales-chart.html?raw";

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

const SAMPLES: Record<string, Sample> = {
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
    tool: "get_sales_summary",
    input: { group_by: group },
    result: { text: `Sales by ${group} (made-up preview data).`, data: summary },
    // The chart calls no tools.
    onCall: () => null,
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
