import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nextStepsFor } from "../src/event-actions";
import { readEvents } from "../src/event-outbox";
import { THRESHOLD_REACHED } from "../src/events";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql";
import { tenantDatabase } from "../src/tenant-db";
import { connectUser, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply, toolCall } from "./mcp";
import { hasDatabase, owner } from "./owner";

// Prompt 5: how an event leads the model to show a widget or start a report
// task. The example flow, run end to end:
//   1. an order takes the month past the company's target;
//   2. the outbox now holds order.created and sales.threshold_reached;
//   3. each event's next steps name real tools with arguments they accept;
//   4. the "show" steps are called at once and are the tools with widgets
//      (the orders table, the sales chart);
//   5. the "offer" step (the report task) is called only after the user's yes.

describe("nextStepsFor", () => {
  it("order.created: shows the day's orders, and the month's top customers for a large sale", () => {
    const occurrence = { name: "order.created", data: { order_date: "2023-06-30", total: 900 } } as const;
    expect(nextStepsFor(occurrence)).toEqual([
      expect.objectContaining({ kind: "show", tool: "list_orders", arguments: { from: "2023-06-30", to: "2023-06-30", limit: 10 } }),
    ]);
    const large = nextStepsFor(occurrence, 500);
    expect(large[1]).toMatchObject({ kind: "show", tool: "get_sales_summary", arguments: { group_by: "customer", from: "2023-06-01", to: "2023-06-30", limit: 5 } });
  });

  it("sales.threshold_reached: shows the year so far and only OFFERS the report", () => {
    const steps = nextStepsFor({ name: THRESHOLD_REACHED, data: { month: "2024-02" } });
    expect(steps).toEqual([
      expect.objectContaining({ kind: "show", tool: "get_sales_summary", arguments: { group_by: "month", from: "2024-01-01", to: "2024-02-29" } }),
      expect.objectContaining({ kind: "offer", tool: "generate_sales_report", arguments: { year: 2024 } }),
    ]);
  });
});

let eve: ConnectedUser;
let nextId = 1;

beforeAll(async () => {
  if (!hasDatabase) return;
  eve = await connectUser("Flow Eve");
  await owner().begin(async (tx) => {
    for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [eve.orgId, DEMO_ORG]);
  });
});

afterAll(async () => {
  if (!hasDatabase) return;
  await owner().begin(async (tx) => {
    for (const table of ["event_outbox", "sales_reports", "order_items", "orders", "customers", "products", "categories", "company_settings"]) {
      await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [eve.orgId]);
    }
  });
});

async function call(tool: string, args: Record<string, unknown>) {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, eve.token)));
}

describe.skipIf(!hasDatabase)("the example flow: event → widget → report task", { timeout: 120_000 }, () => {
  it("runs from an order to a chart, and starts the report only after a yes", async () => {
    // 1. Eve's company sets a monthly target, then an order passes it. (The
    //    order is dated today: create_order always is.)
    const target = await call("update_company_settings", { monthly_sales_target: 1 });
    expect(target.result?.isError).not.toBe(true);
    const order = await call("create_order", { customer_email: "sara.malik@example.com", lines: [{ product: "Desk lamp", quantity: 1 }] });
    expect(order.result?.isError).not.toBe(true);

    // 2. Both events are in the outbox, for Eve's company only.
    const run = tenantDatabase(env, { orgId: eve.orgId, tier: "shared", databaseBinding: "HYPERDRIVE" });
    const { events } = await run((tx) => readEvents(tx, eve.orgId, { after: 0, names: ["order.created", "sales.threshold_reached"], limit: 10 }));
    const threshold = events.find((event) => event.occurrence.name === THRESHOLD_REACHED);
    expect(threshold).toBeDefined();

    // 3. The next steps name real tools, and those tools accept the arguments.
    const listed = await readReply(await exports.default.fetch(mcpRequest(nextId++, "tools/list", {}, bearer(eve.token))));
    const tools = listed.result?.tools as { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
    const steps = events.flatMap((event) => nextStepsFor(event.occurrence));
    for (const step of steps) {
      expect(tools.map((tool) => tool.name)).toContain(step.tool);
    }

    // 4. Every "show" step is read-only and shows a widget: call it now.
    for (const step of steps.filter((s) => s.kind === "show")) {
      expect(tools.find((tool) => tool.name === step.tool)?._meta?.ui?.resourceUri, step.tool).toMatch(/^ui:\/\//);
      const shown = await call(step.tool, step.arguments);
      expect(shown.result?.isError, step.tool).not.toBe(true);
      expect(shown.result?.structuredContent, step.tool).toBeDefined();
    }

    // 5. The "offer" step waits for the user. After their yes, the model
    //    starts the report task and gets a report_id to follow.
    const offer = nextStepsFor(threshold!.occurrence).find((step) => step.kind === "offer")!;
    expect(offer.tool).toBe("generate_sales_report");
    const userSaidYes = true;
    if (userSaidYes) {
      const started = await call(offer.tool, offer.arguments);
      expect(started.result?.isError).not.toBe(true);
      expect(started.result?.structuredContent).toMatchObject({ report_id: expect.any(String), year: offer.arguments.year });
    }
  });
});
