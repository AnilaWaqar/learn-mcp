// The generative-UI tools (step 19):
//
// - show_dashboard: the model composes one screen from approved panels
//   (src/dashboard.ts) for a question such as "how did we do last quarter?".
// - get_sales_forecast: an ESTIMATE of the next months' revenue
//   (src/forecast.ts), drawn by the Sales chart with estimate bars.
//
// Both only read. The company and user come from the verified token
// (`tenant`); no input names either. The business data is read through
// inTenant (one transaction, row-level security), the draft through the
// caller's own Durable Object, and the currency from the company's settings.
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { DASHBOARD_PANELS_HELP, dashboardInput, dashboardOutput, describeDashboard, draftPanel, fillPanels, resolvePeriod, type Dashboard } from "./dashboard";
import { toolError, withDatabase } from "./errors";
import { MAX_AHEAD, MIN_MONTHS, describeForecast, forecastFrom, monthlyRevenue } from "./forecast";
import { getSettings } from "./settings";
import type { TenantContext } from "./tenant";
import type { TenantRunner } from "./tenant-db";
import type { UserStateHandle } from "./user-state";
import { WIDGETS } from "./widgets";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

// The currency is a label on the numbers; a settings hiccup shouldn't stop
// the dashboard, so it falls back to none.
async function currencyOf(kv: KVNamespace, inTenant: TenantRunner, tenant: TenantContext): Promise<string | null> {
  try {
    return (await getSettings(kv, inTenant, tenant)).settings?.currency ?? null;
  } catch {
    return null;
  }
}

export function registerDashboardTools(
  server: McpServer,
  inTenant: TenantRunner,
  tenant: TenantContext,
  userState: Pick<UserStateHandle, "getDraft">,
  kv: KVNamespace,
  now: () => Date = () => new Date(),
): void {
  registerAppTool(
    server,
    "show_dashboard",
    {
      title: "Show a sales dashboard",
      description:
        "Compose ONE dashboard screen from 1 to 4 panels. Use this for an overview question that needs more than one " +
        "view: 'how did we do last quarter?', 'give me a morning overview', 'what's in my draft and did my import " +
        "finish?' (draft and imports panels, not view_draft plus get_import_status). It is also the way to check " +
        "imports or reports when the user gives no id. A morning overview or 'what needs my attention?' is kpis, " +
        "draft, imports and reports (the draft is the user's own unfinished work, so keep it). When the question " +
        "also asks about the future ('and where we're heading'), put a forecast panel in the same dashboard instead " +
        "of calling get_sales_forecast as well. Otherwise pick only the panels the " +
        `question needs: ${DASHBOARD_PANELS_HELP} ` +
        "The sales panels cover `period` (calendar periods from today, or custom from/to dates). In apps that show " +
        "screens, the panels appear together with buttons to switch the period; the text answer has every number. " +
        "For a single chart use get_sales_summary, for browsing or filtering orders list_orders, for a forecast on " +
        "its own get_sales_forecast, for entering an order open_order_form. It changes nothing.",
      _meta: { ui: { resourceUri: WIDGETS.dashboard.uri } },
      inputSchema: dashboardInput,
      outputSchema: dashboardOutput,
      annotations: { title: "Show a sales dashboard", ...READ_ONLY },
    },
    async (input) => {
      const today = now();
      const period = resolvePeriod(input, today);
      return withDatabase("show_dashboard", "Try again in a moment, or ask for fewer panels.", async () => {
        const filled = await inTenant((tx) => fillPanels(tx, { orgId: tenant.orgId, userId: tenant.userId }, input.panels, period, today));
        const panels = await Promise.all(
          filled.map(async (panel) => {
            if (panel) return panel;
            // The draft: the caller's own Durable Object, named from the token.
            const current = await userState.getDraft();
            return draftPanel(current.ok ? current.draft : null);
          }),
        );
        const dashboard: Dashboard = {
          title: input.title,
          period: { label: period.label, from: period.from, to: period.to, previous_label: period.previous.label },
          currency: await currencyOf(kv, inTenant, tenant),
          panels,
        };
        return { content: [{ type: "text" as const, text: describeDashboard(dashboard) }], structuredContent: dashboard };
      });
    },
  );

  registerAppTool(
    server,
    "get_sales_forecast",
    {
      title: "Forecast sales (chart, estimate)",
      description:
        "An ESTIMATE of revenue for the next 1 to 6 months: a straight-line trend through the last 12 complete " +
        `months with sales. It needs at least ${MIN_MONTHS} months of sales, and refuses otherwise. Use this for ` +
        "'what will we sell next quarter?' or 'show me the sales forecast'. In apps that show screens, it appears " +
        "as a bar chart where the forecast bars are marked as estimates. Always call the numbers estimates when you " +
        "quote them. Not for actual past sales: use get_sales_summary. When the same question also wants past " +
        "numbers ('2025 and where we're heading'), use show_dashboard with a forecast panel instead, so it is one " +
        "screen. It changes nothing.",
      _meta: { ui: { resourceUri: WIDGETS.salesChart.uri } },
      inputSchema: z.strictObject({
        months: z
          .number({ error: `months must be a whole number from 1 to ${MAX_AHEAD}.` })
          .int(`months must be a whole number from 1 to ${MAX_AHEAD}.`)
          .min(1, "months must be at least 1.")
          .max(MAX_AHEAD, `months can be at most ${MAX_AHEAD}: a straight line says little further ahead.`)
          .default(3)
          .describe(`How many months ahead, 1 to ${MAX_AHEAD}. 'Next quarter' is 3. Defaults to 3.`),
      }),
      outputSchema: z.object({
        kind: z.literal("forecast"),
        currency: z.string().nullable(),
        history: z.array(z.object({ month: z.string(), revenue: z.number() })).describe("Actual revenue by month."),
        forecast: z
          .array(z.object({ month: z.string(), revenue: z.number(), estimate: z.literal(true) }))
          .describe("Estimated revenue by month. Estimates, not sales."),
        trend_per_month: z.number().describe("How much the trend line rises (or falls, if negative) each month."),
      }),
      annotations: { title: "Forecast sales (chart, estimate)", ...READ_ONLY },
    },
    async ({ months }) =>
      withDatabase("get_sales_forecast", "Try again in a moment.", async () => {
        const thisMonth = now().toISOString().slice(0, 7);
        const result = forecastFrom(await inTenant((tx) => monthlyRevenue(tx, tenant.orgId, thisMonth)), months);
        if (!result.ok) {
          return toolError(`${result.reason} Show actual sales with get_sales_summary (group_by month) instead.`, "refused");
        }
        const currency = await currencyOf(kv, inTenant, tenant);
        return {
          content: [{ type: "text" as const, text: describeForecast(result, currency) }],
          structuredContent: {
            kind: "forecast" as const,
            currency,
            history: result.history,
            forecast: result.forecast,
            trend_per_month: result.slope,
          },
        };
      }),
  );
}
