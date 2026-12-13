import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import routing from "../evals/widgets.json";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql";
import { WIDGETS } from "../src/widgets";
import { connectUser, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply, toolCall } from "./mcp";
import { hasDatabase, owner } from "./owner";

// Which screen does the model pick? (step 09, prompt 6). The model chooses a
// tool from its name and description alone, so the three tools with a screen
// must each say when to use them and point to the right tool when they're the
// wrong one. The prompt set in evals/widgets.json says which tool and widget
// each request should produce; here we check that every entry is a call the
// server really accepts. Whether a model picks them is checked in Claude and
// ChatGPT (prompt 7).

type WidgetKey = keyof typeof WIDGETS;
interface RoutedPrompt {
  prompt: string;
  tool: string;
  widget: WidgetKey | null;
  arguments: Record<string, unknown>;
}
interface JsonSchema {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  items?: JsonSchema;
}
interface ListedTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: JsonSchema;
  annotations?: { readOnlyHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
}

const PROMPTS = routing.prompts as RoutedPrompt[];
// The report the TaskStatus prompts ask about (step 14): a fixed id, so the
// prompt set can name it, saved in Routing Alice's company in beforeAll.
const REPORT_ID = "3f2b8c1e-0000-4000-8000-000000000014";
let alice: ConnectedUser;
let tools: ListedTool[];
let nextId = 95000;

beforeAll(async () => {
  alice = await connectUser("Routing Alice");
  const reply = await readReply(await exports.default.fetch(mcpRequest(nextId++, "tools/list", {}, bearer(alice.token))));
  tools = reply.result?.tools as ListedTool[];
  if (!hasDatabase) return;
  await owner().begin(async (tx) => {
    for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [alice.orgId, DEMO_ORG]);
    // A report part-way through reading its orders, as a run would leave it.
    await tx.unsafe(
      `INSERT INTO public.sales_reports (org_id, report_id, requested_by, request_id, year, years, planned_orders, current_step)
       VALUES ($1, $2, $3, 'routing-test', 2024, 2, 340, 'reading orders, page 1 of about 4')`,
      [alice.orgId, REPORT_ID, alice.userId],
    );
  });
});

afterAll(async () => {
  if (!hasDatabase) return;
  await owner().begin(async (tx) => {
    for (const table of ["sales_reports", "order_items", "orders", "customers", "products", "categories", "company_settings"]) {
      await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [alice.orgId]);
    }
  });
});

const tool = (name: string) => tools.find((candidate) => candidate.name === name)!;

// Each tool with a screen: the screen its description names, and the tools it
// must send the model to instead when it's the wrong one.
const SCREENS = [
  { name: "list_orders", widget: WIDGETS.ordersTable, screen: /orders table/, title: /table/, alternatives: ["get_sales_summary", "create_order", "open_order_form"] },
  { name: "get_sales_summary", widget: WIDGETS.salesChart, screen: /bar chart/, title: /chart/, alternatives: ["list_orders", "answer_business_question"] },
  { name: "open_order_form", widget: WIDGETS.orderForm, screen: /form/, title: /form/, alternatives: ["create_order", "find_products", "list_orders"] },
  {
    name: "get_report_status",
    widget: WIDGETS.taskStatus,
    screen: /progress screen/,
    title: /progress/,
    alternatives: ["start_sales_report", "generate_sales_report", "approve_report", "get_sales_summary"],
  },
  // Step 19.
  {
    name: "show_dashboard",
    widget: WIDGETS.dashboard,
    screen: /dashboard screen/,
    title: /dashboard/,
    alternatives: ["get_sales_summary", "list_orders", "get_sales_forecast", "open_order_form"],
  },
  { name: "get_sales_forecast", widget: WIDGETS.salesChart, screen: /bar chart/, title: /chart/, alternatives: ["get_sales_summary"] },
] as const;

describe.each(SCREENS)("the description of $name, which shows a screen", ({ name, widget, screen, title, alternatives }) => {
  it("names its screen, in the description and the title", () => {
    expect(tool(name).description).toMatch(screen);
    expect(tool(name).title).toMatch(title);
  });

  it("says when to use it, with example requests", () => {
    expect(tool(name).description).toMatch(/Use this (when|for)/);
    expect(tool(name).description).toMatch(/'[^']+'/); // at least one quoted example request
  });

  it("sends the model to the right tool when it's the wrong one", () => {
    for (const alternative of alternatives) expect(tool(name).description).toContain(alternative);
  });

  it("has a widget resource whose description names the tool", () => {
    expect(widget.description).toContain(name);
  });
});

describe("the neighbouring tools, which show no screen", () => {
  it("send the overlapping requests to the tools with a screen", () => {
    // answer_business_question has monthly_revenue, top_products,
    // best_customers and recent_orders, the same data as the chart and table.
    expect(tool("answer_business_question").description).toContain("get_sales_summary");
    expect(tool("answer_business_question").description).toContain("list_orders");
    // An order dictated in full goes straight to create_order, not the form.
    expect(tool("create_order").description).toContain("open_order_form");
    // A catalog search is not a sales ranking.
    expect(tool("find_products").description).toContain("get_sales_summary");
  });
});

// Is `value` acceptable to `schema`? Only what the prompt set uses: objects,
// required keys, no extra keys, enums and basic types.
function schemaProblems(value: unknown, schema: JsonSchema, at = "arguments"): string[] {
  if (schema.enum && !schema.enum.includes(value)) return [`${at} isn't one of ${JSON.stringify(schema.enum)}`];
  if (schema.type === "string" && typeof value !== "string") return [`${at} should be a string`];
  if ((schema.type === "integer" || schema.type === "number") && typeof value !== "number") return [`${at} should be a number`];
  if (schema.type === "array") {
    if (!Array.isArray(value)) return [`${at} should be a list`];
    return value.flatMap((item, index) => (schema.items ? schemaProblems(item, schema.items, `${at}[${index}]`) : []));
  }
  if (schema.type === "object") {
    if (typeof value !== "object" || value === null) return [`${at} should be an object`];
    const record = value as Record<string, unknown>;
    const properties = schema.properties ?? {};
    return [
      ...(schema.required ?? []).filter((key) => !(key in record)).map((key) => `${at}.${key} is missing`),
      ...Object.keys(record).filter((key) => !(key in properties)).map((key) => `${at}.${key} isn't an input`),
      ...Object.entries(record).flatMap(([key, item]) => (properties[key] ? schemaProblems(item, properties[key], `${at}.${key}`) : [])),
    ];
  }
  return [];
}

describe("the routing prompt set (evals/widgets.json)", () => {
  it("has several prompts per widget, and near misses that pick no widget", () => {
    for (const key of Object.keys(WIDGETS)) {
      expect(PROMPTS.filter((item) => item.widget === key).length, key).toBeGreaterThanOrEqual(4);
    }
    expect(PROMPTS.filter((item) => item.widget === null).length).toBeGreaterThanOrEqual(5);
  });

  it.each(PROMPTS)("'$prompt' → $tool: a real tool, the widget it shows, and arguments it accepts", (item) => {
    const listed = tool(item.tool);
    expect(listed, `${item.tool} isn't a tool`).toBeDefined();
    expect(listed._meta?.ui?.resourceUri ?? null).toBe(item.widget ? WIDGETS[item.widget].uri : null);
    expect(schemaProblems(item.arguments, listed.inputSchema)).toEqual([]);
  });
});

describe.skipIf(!hasDatabase)("the routing prompt set, called for real", () => {
  // Only the read-only tools: calling create_order would make an order, and
  // upgrade_plan would open a Stripe Checkout (step 20).
  const readOnly = PROMPTS.filter((item) => item.tool !== "create_order" && item.tool !== "upgrade_plan");

  it.each(readOnly)("'$prompt' → $tool answers without an error", async (item) => {
    expect(tool(item.tool).annotations?.readOnlyHint).toBe(true);
    const reply = await readReply(await exports.default.fetch(toolCall(nextId++, item.tool, item.arguments, alice.token)));
    const text = (reply.result?.content as { text: string }[] | undefined)?.[0]?.text;
    expect(reply.result?.isError ?? false, text).toBe(false);
    // A prompt that should show a screen gives it something to show.
    if (item.widget === "taskStatus") {
      // The progress screen follows one report: the one the prompt names.
      expect(reply.result?.structuredContent, item.prompt).toMatchObject({ report_id: REPORT_ID, year: 2024, years: 2 });
    } else if (item.widget) {
      const data = reply.result?.structuredContent as Record<string, unknown[]>;
      // Step 19: the dashboard has panels, the forecast its estimate months;
      // step 20: the plan screen its usage meters.
      const rows = data.orders ?? data.rows ?? data.customers ?? data.panels ?? data.forecast ?? data.usage;
      expect(rows?.length, item.prompt).toBeGreaterThan(0);
    }
  });
});
