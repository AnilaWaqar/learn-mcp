import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql";
import { WIDGETS } from "../src/widgets";
import { connectUser, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply, toolCall, type JsonRpcResponse } from "./mcp";
import { hasDatabase, owner } from "./owner";

// MCP Apps (step 09): the tools that have a screen point at a ui:// resource,
// the resource is one self-contained HTML file of the standard MCP Apps type,
// and the data behind the screen is still a complete text answer for hosts
// that show no widgets. Then the calls a widget makes back through the host
// (the next page, creating an order) stay inside the caller's company.

const MCP_APP = "text/html;profile=mcp-app";
let alice: ConnectedUser;
let bob: ConnectedUser;
let nextId = 90000;

beforeAll(async () => {
  alice = await connectUser("Widget Alice");
  bob = await connectUser("Widget Bob");
  if (!hasDatabase) return;
  await owner().begin(async (tx) => {
    for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [alice.orgId, DEMO_ORG]);
  });
});

afterAll(async () => {
  if (!hasDatabase) return;
  await owner().begin(async (tx) => {
    for (const table of ["order_items", "orders", "customers", "products", "categories", "company_settings"]) {
      await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [alice.orgId]);
    }
  });
});

async function rpc(user: ConnectedUser, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return readReply(await exports.default.fetch(mcpRequest(nextId++, method, params, { ...bearer(user.token), ...headers })));
}
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}

// Each tool with a screen, and the widget it points at.
const LINKED = [
  ["list_orders", WIDGETS.ordersTable],
  ["get_sales_summary", WIDGETS.salesChart],
  ["open_order_form", WIDGETS.orderForm],
  ["get_report_status", WIDGETS.taskStatus],
  // Step 19: the composed dashboard, and the forecast on the sales chart.
  ["show_dashboard", WIDGETS.dashboard],
  ["get_sales_forecast", WIDGETS.salesChart],
  // Step 20: the plan and usage.
  ["get_my_plan", WIDGETS.myPlan],
] as const;

describe.each(LINKED)("the widget for %s, as the host sees it", (toolName, widget) => {
  it("is linked from the tool with the standard _meta.ui.resourceUri", async () => {
    const tools = (await rpc(alice, "tools/list")).result?.tools as { name: string; _meta?: Record<string, unknown> }[];
    const tool = tools.find((candidate) => candidate.name === toolName)!;
    expect(tool._meta).toMatchObject({ ui: { resourceUri: widget.uri } });
    // ext-apps also writes the older flat key, which some hosts still read.
    expect(tool._meta?.["ui/resourceUri"]).toBe(widget.uri);
    // Nothing client-specific: no ChatGPT-only (openai/...) keys anywhere.
    expect(JSON.stringify(tools)).not.toMatch(/"openai\//);
  });

  it("is listed as a resource of the MCP Apps type", async () => {
    const resources = (await rpc(alice, "resources/list")).result?.resources as { uri: string; mimeType?: string }[];
    expect(resources).toContainEqual(expect.objectContaining({ uri: widget.uri, mimeType: MCP_APP }));
  });

  it("serves one self-contained HTML file: nothing loaded from elsewhere", async () => {
    const reply = await rpc(alice, "resources/read", { uri: widget.uri }, { "Mcp-Name": widget.uri });
    const [content] = reply.result?.contents as { uri: string; mimeType: string; text: string }[];
    expect(content).toMatchObject({ uri: widget.uri, mimeType: MCP_APP });
    const html = content!.text;
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).toContain('<div id="root"></div>');
    // The host's iframe blocks fetching scripts and styles from anywhere else,
    // so everything must be inline.
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+href=/i);
    expect(html).not.toMatch(/import\(["']https?:/);
    expect(html).not.toContain("window.openai");
    // Small enough to send each time (the build stops at 600 KB).
    expect(html.length).toBeLessThan(600 * 1024);
  });

  it("is the same file for every company: code, not data", async () => {
    const read = async (user: ConnectedUser) =>
      ((await rpc(user, "resources/read", { uri: widget.uri }, { "Mcp-Name": widget.uri })).result
        ?.contents as { text: string }[])[0]!.text;
    expect(await read(bob)).toBe(await read(alice));
  });
});

describe("the widget resources", () => {
  it("are exactly the six widgets the tools with a screen point at", async () => {
    const resources = (await rpc(alice, "resources/list")).result?.resources as { uri: string }[];
    // Two tools share the Sales chart (step 19: the forecast), so each widget is listed once.
    expect(resources.map((resource) => resource.uri).sort()).toEqual([...new Set(LINKED.map(([, widget]) => widget.uri))].sort());
  });
});

describe.skipIf(!hasDatabase)("the data behind the OrdersTable", () => {
  it("is still a complete text answer, for hosts that show no widgets", async () => {
    const reply = await call(alice, "list_orders", { limit: 5 });
    const page = reply.result?.structuredContent as { orders: { order_id: string }[]; nextCursor: string | null };
    const text = (reply.result?.content as { text: string }[])[0]!.text;
    expect(page.orders).toHaveLength(5);
    for (const order of page.orders) expect(text).toContain(order.order_id);
    expect(text).toContain(page.nextCursor!);
  });

  it("gives the widget's 'Load more' (the same filters plus the cursor) the next page of the caller's own orders", async () => {
    // What the widget sends through the host: the model's arguments, plus the cursor.
    const first = (await call(alice, "list_orders", { limit: 5 })).result?.structuredContent as {
      orders: { order_id: string }[];
      nextCursor: string;
    };
    const second = (await call(alice, "list_orders", { limit: 5, cursor: first.nextCursor })).result?.structuredContent as {
      orders: { order_id: string }[];
    };
    expect(second.orders).toHaveLength(5);
    const firstIds = first.orders.map((order) => order.order_id);
    for (const order of second.orders) expect(firstIds).not.toContain(order.order_id);
  });

  it("refuses another company's widget call: Bob can't use Alice's cursor, and sees none of her orders", async () => {
    const first = (await call(alice, "list_orders", { limit: 5 })).result?.structuredContent as { nextCursor: string };
    const stolen = await call(bob, "list_orders", { limit: 5, cursor: first.nextCursor });
    expect(stolen.result?.isError).toBe(true);
    expect((stolen.result?.content as { text: string }[])[0]!.text).toContain("another connection");
    const own = (await call(bob, "list_orders", { limit: 50 })).result?.structuredContent as { orders: unknown[] };
    expect(own.orders).toEqual([]);
  });
});

describe.skipIf(!hasDatabase)("the data behind the SalesChart", () => {
  it("is still a complete text answer: every bar's name and revenue, and the total", async () => {
    for (const group_by of ["month", "product", "customer"]) {
      const reply = await call(alice, "get_sales_summary", { group_by, limit: 10 });
      const summary = reply.result?.structuredContent as { rows: Record<string, unknown>[]; totals: { revenue: number } };
      const text = (reply.result?.content as { text: string }[])[0]!.text;
      expect(summary.rows.length).toBeGreaterThan(0);
      for (const row of summary.rows) {
        expect(text).toContain(String(row[group_by]));
        expect(text).toContain(String(row.revenue));
      }
      expect(text).toContain(`revenue ${summary.totals.revenue}`);
    }
  });
});

describe.skipIf(!hasDatabase)("the OrderForm: open_order_form, then create_order from inside the widget", () => {
  it("gives the form the company's customers and products, also as text", async () => {
    const reply = await call(alice, "open_order_form", {});
    const form = reply.result?.structuredContent as {
      customers: { name: string; email: string }[];
      products: { name: string; price: number }[];
    };
    expect(reply.result?.isError).toBeFalsy();
    expect(form.customers).toContainEqual(expect.objectContaining({ email: "sara.malik@example.com" }));
    expect(form.products).toContainEqual(expect.objectContaining({ name: "Ergonomic chair" }));
    expect(form.customers.length).toBeLessThanOrEqual(100);
    expect(form.products.length).toBeLessThanOrEqual(100);
    for (const product of form.products) expect(typeof product.price).toBe("number");
    // The text behind the screen lists the same choices.
    const text = (reply.result?.content as { text: string }[])[0]!.text;
    for (const customer of form.customers) expect(text).toContain(customer.email);
    for (const product of form.products) expect(text).toContain(product.name);
  });

  it("creates the order the widget sends through the host, priced as the form showed", async () => {
    const form = (await call(alice, "open_order_form", {})).result?.structuredContent as {
      products: { name: string; price: number }[];
    };
    const chair = form.products.find((product) => product.name === "Ergonomic chair")!;
    // Exactly what the OrderForm sends with app.callServerTool.
    const reply = await call(alice, "create_order", {
      customer_email: "sara.malik@example.com",
      lines: [{ product: "Ergonomic chair", quantity: 2 }],
    });
    const order = reply.result?.structuredContent as { order_id: string; total: number };
    expect(reply.result?.isError).toBeFalsy();
    expect(order.order_id).toMatch(/^SO-\d+$/);
    expect(order.total).toBeCloseTo(chair.price * 2, 2);
    // It's a real order in Alice's company: list_orders finds it.
    const listed = await call(alice, "list_orders", { customer_email: "sara.malik@example.com", limit: 50 });
    expect(JSON.stringify(listed.result?.structuredContent)).toContain(order.order_id);
  });

  it("stays in the caller's company: Bob's form shows none of Alice's data, and his create_order can't reach her customer", async () => {
    const bobForm = await call(bob, "open_order_form", {});
    const shown = JSON.stringify(bobForm.result);
    expect(shown).not.toContain("sara.malik@example.com");
    expect(shown).not.toContain("Ergonomic chair");
    expect(bobForm.result?.structuredContent).toMatchObject({ customers: [], products: [] });
    // Bob's widget sending Alice's customer and product (a stale or forged
    // form) is refused, and nothing is written in her company.
    const before = (await call(alice, "list_orders", { limit: 50 })).result?.structuredContent as { orders: unknown[] };
    const forged = await call(bob, "create_order", {
      customer_email: "sara.malik@example.com",
      lines: [{ product: "Ergonomic chair", quantity: 1 }],
    });
    expect(forged.result?.isError).toBe(true);
    expect((forged.result?.content as { text: string }[])[0]!.text).toContain("No customer with the email");
    const after = (await call(alice, "list_orders", { limit: 50 })).result?.structuredContent as { orders: unknown[] };
    expect(after.orders).toEqual(before.orders);
  });
});
