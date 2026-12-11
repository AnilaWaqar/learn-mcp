import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_ORG, SEED_STEPS } from "../../src/seed-sql";
import { connectUser, reconnectUser, type ConnectedUser } from "../../test/auth";
import { addToCompany } from "../../test/invite";
import { readReply, sendConfirmed, toolCall, type JsonRpcResponse } from "../../test/mcp";
import { hasDatabase, owner } from "../../test/owner";

// The dashboard (step 19) mixes data with three different owners, and each
// panel must use the right one:
//
//   the company's sales (kpis, trend, ranking, orders, forecast, reports):
//     everyone in the company, no one outside it;
//   the draft order and the imports: only the person who made them.
//
// Asma (admin) and Bilal (member) share a company with the demo sales;
// Carol has a company of her own with no sales. Each calls show_dashboard
// through /mcp with their own token, as Claude and ChatGPT do.

let asma: ConnectedUser;
let bilal: ConnectedUser;
let carol: ConnectedUser;
const ASMA_IMPORT = crypto.randomUUID();

beforeAll(async () => {
  if (!hasDatabase) return;
  asma = await connectUser("Dash Asma");
  const bilalEmail = `${crypto.randomUUID()}@example.com`;
  const bilalHome = await connectUser("Dash Bilal", { email: bilalEmail });
  await addToCompany(asma, bilalHome, bilalEmail, "member");
  bilal = await reconnectUser(bilalEmail, asma.orgId);
  carol = await connectUser("Dash Carol");
  await owner().begin(async (tx) => {
    for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [asma.orgId, DEMO_ORG]);
    // One finished import of Asma's, written straight in (the queue isn't the point here).
    await tx`
      INSERT INTO public.imports (org_id, import_id, user_id, request_id, status, total_rows, finished_at)
      VALUES (${asma.orgId}, ${ASMA_IMPORT}, ${asma.userId}, 'dashboard-test', 'finished', 3, now())`;
  });
}, 120_000);

afterAll(async () => {
  if (!hasDatabase) return;
  await owner().begin(async (tx) => {
    for (const table of ["imports", "order_items", "orders", "customers", "products", "categories", "company_settings"]) {
      await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [asma.orgId]);
    }
  });
});

let nextId = 19_400_000;
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}

interface Panel {
  kind: string;
  [key: string]: unknown;
}
async function dashboard(user: ConnectedUser, panels: Record<string, unknown>[]): Promise<{ panels: Panel[]; text: string }> {
  const reply = await call(user, "show_dashboard", { title: "Test", period: "custom", from: "2000-01-01", to: "2030-12-31", panels });
  expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeUndefined();
  const { panels: filled } = reply.result?.structuredContent as { panels: Panel[] };
  return { panels: filled, text: JSON.stringify(reply.result) };
}
const panel = (panels: Panel[], kind: string) => panels.find((p) => p.kind === kind)!;

describe.skipIf(!hasDatabase)("the dashboard's panels and their owners", { timeout: 120_000 }, () => {
  it("shows the company's sales to everyone in it, and to no one outside it", async () => {
    const asks = [{ kind: "kpis" }, { kind: "ranking", by: "customer", limit: 10 }, { kind: "orders", limit: 10 }];
    const asmaView = await dashboard(asma, asks);
    const bilalView = await dashboard(bilal, asks);
    const carolView = await dashboard(carol, asks);

    const revenue = (view: { panels: Panel[] }) => (panel(view.panels, "kpis").current as { revenue: number }).revenue;
    expect(revenue(asmaView)).toBeGreaterThan(0);
    expect(revenue(bilalView)).toBe(revenue(asmaView));
    expect(revenue(carolView)).toBe(0);

    expect(asmaView.text).toContain("Sara Malik");
    expect(carolView.text).not.toContain("Sara Malik");
    expect(panel(carolView.panels, "orders").orders).toEqual([]);
  });

  it("shows each person only their own draft, even inside one company", async () => {
    for (const who of [asma, bilal]) await sendConfirmed((args) => call(who, "clear_draft", args));
    await call(asma, "add_to_draft", { customer_email: "sara.malik@example.com", product: "Desk lamp", quantity: 2 });

    const asmaDraft = panel((await dashboard(asma, [{ kind: "draft" }])).panels, "draft");
    const bilalDraft = panel((await dashboard(bilal, [{ kind: "draft" }])).panels, "draft");
    expect(asmaDraft.lines).toEqual([{ product: "Desk lamp", quantity: 2 }]);
    expect(bilalDraft.lines).toEqual([]);
    expect(bilalDraft.customer).toBeNull();

    await sendConfirmed((args) => call(asma, "clear_draft", args));
  });

  it("shows each person only their own imports, even inside one company", async () => {
    const asmaImports = panel((await dashboard(asma, [{ kind: "imports" }])).panels, "imports").imports as { import_id: string }[];
    const bilalImports = panel((await dashboard(bilal, [{ kind: "imports" }])).panels, "imports").imports as { import_id: string }[];
    const carolImports = panel((await dashboard(carol, [{ kind: "imports" }])).panels, "imports").imports as { import_id: string }[];
    expect(asmaImports.map((i) => i.import_id)).toContain(ASMA_IMPORT);
    expect(bilalImports.map((i) => i.import_id)).not.toContain(ASMA_IMPORT);
    expect(carolImports).toEqual([]);
  });

  it("forecasts from the caller's own company's months, or refuses without enough of them", async () => {
    const asmaForecast = await call(asma, "get_sales_forecast", { months: 3 });
    expect(asmaForecast.result?.isError, JSON.stringify(asmaForecast.result?.content)).toBeUndefined();
    const result = asmaForecast.result?.structuredContent as { forecast: { estimate: boolean }[] };
    expect(result.forecast).toHaveLength(3);
    expect(result.forecast.every((month) => month.estimate === true)).toBe(true);

    const carolForecast = await call(carol, "get_sales_forecast", { months: 3 });
    expect(carolForecast.result?.isError).toBe(true);
    expect(JSON.stringify(carolForecast.result?.content)).toContain("at least 6");
  });

  it("takes no company or user from the model", async () => {
    const reply = await call(bilal, "show_dashboard", { title: "x", panels: [{ kind: "draft" }], org_id: carol.orgId });
    expect(JSON.stringify(reply.result ?? reply.error)).not.toContain("Desk lamp");
    expect(reply.result?.isError ?? Boolean(reply.error)).toBe(true);
  });
});
