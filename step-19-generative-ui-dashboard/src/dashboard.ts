// The dashboard (step 19): the model composes a screen from APPROVED parts.
//
// show_dashboard takes a period and 1 to 4 panels, each one kind from the
// fixed list below. The server fills every panel for the signed-in company
// (and, for the draft and imports, the signed-in user) and returns plain
// data; the dashboard widget draws each kind with a part from the widget
// library. The model never sends HTML, SQL or a company: an unknown kind is
// refused by the schema, with the allowed kinds in the message, so the model
// can retry or answer in text (book lesson 20.10).
import { z } from "zod";
import type { Tx } from "./db";
import { forecastFrom, monthlyRevenue, type Forecast } from "./forecast";
import { listOrders, salesSummary, salesTotals, type DateRange, type Row } from "./sales";
import type { Draft } from "./user-state";

// ---------------------------------------------------------------------------
// Input

export const PERIODS = ["this_month", "last_month", "this_quarter", "last_quarter", "this_year", "last_year", "custom"] as const;
export type Period = (typeof PERIODS)[number];

export const PANEL_KINDS = ["kpis", "trend", "ranking", "orders", "forecast", "draft", "imports", "reports"] as const;
export type PanelKind = (typeof PANEL_KINDS)[number];

export const MAX_PANELS = 4;

// The panels in words, for show_dashboard's description.
export const DASHBOARD_PANELS_HELP =
  "kpis (revenue, orders, units and average order against the period before), trend (revenue by month), " +
  "ranking (top products or customers, by: product or customer), orders (the period's latest orders), forecast " +
  "(an ESTIMATE of the next months), draft (the user's own draft order), imports (the user's latest bulk " +
  "imports) and reports (the company's latest year-end reports).";
export const MAX_ROWS = 10;
const RECENT = 5;

const limit = (what: string, fallback: number) =>
  z
    .number({ error: `limit must be a whole number from 1 to ${MAX_ROWS}.` })
    .int(`limit must be a whole number from 1 to ${MAX_ROWS}.`)
    .min(1, "limit must be at least 1.")
    .max(MAX_ROWS, `limit can be at most ${MAX_ROWS}: a dashboard panel stays small.`)
    .default(fallback)
    .describe(`How many ${what}, 1 to ${MAX_ROWS}. Defaults to ${fallback}.`);

// One panel: a discriminated union on `kind`. Each kind is a part the widget
// knows how to draw; nothing else can be asked for.
export const panelSchema = z.discriminatedUnion(
  "kind",
  [
    z.strictObject({ kind: z.literal("kpis").describe("Revenue, orders, units and average order for the period, each against the period before.") }),
    z.strictObject({ kind: z.literal("trend").describe("Revenue by month over the period, as a bar chart.") }),
    z.strictObject({
      kind: z.literal("ranking").describe("The top products or customers by revenue in the period, as a bar chart."),
      by: z.enum(["product", "customer"], { error: "by must be product or customer." }).describe("Rank products or customers."),
      limit: limit("products or customers", 5),
    }),
    z.strictObject({
      kind: z.literal("orders").describe("The period's latest orders, as a table."),
      limit: limit("orders", 5),
    }),
    z.strictObject({
      kind: z.literal("forecast").describe("An ESTIMATE of the next months' revenue from the trend of the last 12 complete months."),
      months: z
        .number({ error: "months must be a whole number from 1 to 6." })
        .int("months must be a whole number from 1 to 6.")
        .min(1, "months must be at least 1.")
        .max(6, "months can be at most 6.")
        .default(3)
        .describe("How many months ahead, 1 to 6. Defaults to 3."),
    }),
    z.strictObject({ kind: z.literal("draft").describe("The signed-in user's own draft order (not the period's).") }),
    z.strictObject({ kind: z.literal("imports").describe("The signed-in user's latest bulk imports and how far each got.") }),
    z.strictObject({ kind: z.literal("reports").describe("The company's latest year-end sales reports and their status.") }),
  ],
  { error: `Each panel's kind must be one of: ${PANEL_KINDS.join(", ")}. Answer in text for anything else.` },
);
export type PanelRequest = z.output<typeof panelSchema>;

const isoDate = (what: string) =>
  z.iso
    .date({ error: `${what} must be a date written as YYYY-MM-DD, e.g. 2025-03-31.` })
    .max(10, `${what} must be a date written as YYYY-MM-DD, e.g. 2025-03-31.`)
    .describe(`${what}, as YYYY-MM-DD. Only with period: "custom".`);

export const dashboardInput = z
  .strictObject({
    title: z
      .string({ error: "title must be a short heading, as text." })
      .trim()
      .min(1, "title can't be empty.")
      .max(80, "title can be at most 80 characters.")
      .describe("A short heading for the screen, in the user's words, e.g. 'Last quarter at a glance'."),
    period: z
      .enum(PERIODS, { error: `period must be one of: ${PERIODS.join(", ")}.` })
      .default("this_month")
      .describe(
        "The calendar period the sales panels cover, counted from today (quarters are calendar quarters). " +
          'Use "custom" with from and to for anything else, e.g. a named month or year. Defaults to this_month.',
      ),
    from: isoDate("The first day to include").optional(),
    to: isoDate("The last day to include").optional(),
    panels: z
      .array(panelSchema, { error: "panels must be a list of 1 to 4 panels." })
      .min(1, "Ask for at least one panel.")
      .max(MAX_PANELS, `A dashboard has at most ${MAX_PANELS} panels. Pick the ones that answer the question.`)
      .describe(`1 to ${MAX_PANELS} panels, drawn in this order. Pick only the ones the question needs.`),
  })
  .refine((input) => input.period !== "custom" || (input.from && input.to), {
    error: 'period "custom" needs both from and to.',
    path: ["from"],
  })
  .refine((input) => input.period === "custom" || (!input.from && !input.to), {
    error: 'from and to go only with period "custom". Leave them out, or set period to "custom".',
    path: ["period"],
  })
  .refine((input) => !input.from || !input.to || input.from <= input.to, { error: "from must be on or before to.", path: ["from"] });
export type DashboardInput = z.output<typeof dashboardInput>;

// ---------------------------------------------------------------------------
// Periods

export interface ResolvedPeriod {
  label: string;
  from: string;
  to: string;
  previous: { label: string; from: string; to: string };
}

const day = (date: Date) => date.toISOString().slice(0, 10);
const utc = (year: number, month: number, date: number) => new Date(Date.UTC(year, month, date));
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// A calendar unit (month, quarter or year) that starts at (year, month).
function unit(kind: "month" | "quarter" | "year", year: number, month: number): { label: string; from: string; to: string } {
  const length = kind === "month" ? 1 : kind === "quarter" ? 3 : 12;
  const label =
    kind === "month" ? `${MONTH_NAMES[month]} ${year}` : kind === "quarter" ? `Q${Math.floor(month / 3) + 1} ${year}` : `${year}`;
  return { label, from: day(utc(year, month, 1)), to: day(utc(year, month + length, 0)) };
}

function shift(kind: "month" | "quarter" | "year", year: number, month: number, by: number) {
  const step = kind === "month" ? 1 : kind === "quarter" ? 3 : 12;
  const start = utc(year, month + by * step, 1);
  return unit(kind, start.getUTCFullYear(), start.getUTCMonth());
}

// Turns the period into dates. A custom range is compared with the same
// number of days just before it.
export function resolvePeriod(input: Pick<DashboardInput, "period" | "from" | "to">, today: Date): ResolvedPeriod {
  if (input.period === "custom") {
    const from = new Date(`${input.from}T00:00:00Z`);
    const to = new Date(`${input.to}T00:00:00Z`);
    // Whole calendar months (the 1st to a month's last day), e.g. "November
    // 2025" for a monthly review: compared with the same number of months
    // just before, so November is compared with October, not with 30 days.
    const months = (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + to.getUTCMonth() - from.getUTCMonth() + 1;
    const lastDay = utc(to.getUTCFullYear(), to.getUTCMonth() + 1, 0).getUTCDate();
    if (from.getUTCDate() === 1 && to.getUTCDate() === lastDay) {
      const before = { from: day(utc(from.getUTCFullYear(), from.getUTCMonth() - months, 1)), to: day(utc(from.getUTCFullYear(), from.getUTCMonth(), 0)) };
      const name = (when: string) => `${MONTH_NAMES[Number(when.slice(5, 7)) - 1]} ${when.slice(0, 4)}`;
      return {
        label: months === 1 ? name(input.from!) : `${input.from} to ${input.to}`,
        from: input.from!,
        to: input.to!,
        previous: { label: months === 1 ? name(before.from) : `${before.from} to ${before.to}`, ...before },
      };
    }
    // Any other range: the same number of days just before it.
    const days = Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1;
    const previousTo = new Date(from.getTime() - 86_400_000);
    const previousFrom = new Date(previousTo.getTime() - (days - 1) * 86_400_000);
    return {
      label: `${input.from} to ${input.to}`,
      from: input.from!,
      to: input.to!,
      previous: { label: `${day(previousFrom)} to ${day(previousTo)}`, from: day(previousFrom), to: day(previousTo) },
    };
  }
  const [when, size] = input.period.split("_") as ["this" | "last", "month" | "quarter" | "year"];
  const year = today.getUTCFullYear();
  const startMonth = size === "month" ? today.getUTCMonth() : size === "quarter" ? Math.floor(today.getUTCMonth() / 3) * 3 : 0;
  const current = shift(size, year, startMonth, when === "this" ? 0 : -1);
  const [cy, cm] = current.from.split("-").map(Number) as [number, number];
  return { ...current, previous: shift(size, cy, cm - 1, -1) };
}

// ---------------------------------------------------------------------------
// Output: one entry per panel, in the order asked. Every panel carries its
// own title, so the screen and the text read the same.

const money = z.number();
const kpiTotals = z.object({ revenue: money, orders: z.number(), units: z.number(), average_order: money });

export const panelResult = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("kpis"), title: z.string(), current: kpiTotals, previous: kpiTotals, previous_label: z.string() }),
  z.object({
    kind: z.literal("trend"),
    title: z.string(),
    months: z.array(z.object({ month: z.string(), revenue: money, orders: z.number() })),
  }),
  z.object({
    kind: z.literal("ranking"),
    title: z.string(),
    by: z.enum(["product", "customer"]),
    rows: z.array(z.object({ name: z.string(), revenue: money, orders: z.number(), units: z.number() })),
  }),
  z.object({
    kind: z.literal("orders"),
    title: z.string(),
    orders: z.array(z.object({ order_id: z.string(), order_date: z.string(), customer: z.string(), products: z.string(), total: money })),
    more: z.boolean().describe("True if the period has more orders: list_orders pages through them."),
  }),
  z.object({
    kind: z.literal("forecast"),
    title: z.string(),
    history: z.array(z.object({ month: z.string(), revenue: money })),
    forecast: z.array(z.object({ month: z.string(), revenue: money, estimate: z.literal(true) })),
    note: z.string().nullable().describe("Why there's no forecast, when there isn't one."),
  }),
  z.object({
    kind: z.literal("draft"),
    title: z.string(),
    customer: z.string().nullable(),
    lines: z.array(z.object({ product: z.string(), quantity: z.number() })),
    last_submitted_order: z.string().nullable(),
    note: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("imports"),
    title: z.string(),
    imports: z.array(
      z.object({ import_id: z.string(), started: z.string(), status: z.string(), total_rows: z.number(), done: z.number(), failed: z.number() }),
    ),
  }),
  z.object({
    kind: z.literal("reports"),
    title: z.string(),
    reports: z.array(
      z.object({ report_id: z.string(), years: z.string(), status: z.string(), current_step: z.string(), started: z.string() }),
    ),
  }),
]);
export type PanelResult = z.output<typeof panelResult>;

export const dashboardOutput = z.object({
  title: z.string(),
  period: z.object({ label: z.string(), from: z.string(), to: z.string(), previous_label: z.string() }),
  currency: z.string().nullable(),
  panels: z.array(panelResult),
});
export type Dashboard = z.output<typeof dashboardOutput>;

// ---------------------------------------------------------------------------
// Queries the dashboard adds (the rest are the sales tools' own).

// The caller's own latest imports (like get_import_status, an import is its
// starter's), with how many rows are done and failed.
export async function recentImports(tx: Tx, orgId: string, userId: string) {
  return tx<{ import_id: string; started: string; status: string; total_rows: number; done: number; failed: number }[]>`
    SELECT i.import_id::text                                            AS import_id,
           to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS started,
           i.status,
           i.total_rows,
           count(r.row_number) FILTER (WHERE r.status = 'done')::int    AS done,
           count(r.row_number) FILTER (WHERE r.status = 'failed')::int  AS failed
    FROM public.imports AS i
    LEFT JOIN public.import_rows AS r ON r.org_id = i.org_id AND r.import_id = i.import_id
    WHERE i.org_id = ${orgId} AND i.user_id = ${userId}
    GROUP BY i.import_id, i.created_at, i.status, i.total_rows
    ORDER BY i.created_at DESC
    LIMIT ${RECENT}`;
}

// The company's latest year-end reports (get_report_status shows any of the
// company's reports to its members, so this does too).
export async function recentReports(tx: Tx, orgId: string) {
  return tx<{ report_id: string; years: string; status: string; current_step: string; started: string }[]>`
    SELECT report_id::text AS report_id,
           CASE WHEN years > 1 THEN year || ' to ' || (year + years - 1) ELSE year::text END AS years,
           status,
           current_step,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS started
    FROM public.sales_reports
    WHERE org_id = ${orgId}
    ORDER BY created_at DESC
    LIMIT ${RECENT}`;
}

// ---------------------------------------------------------------------------
// Filling the panels

const cents = (value: number) => Math.round(value * 100) / 100;

function kpis(row: Row) {
  const orders = Number(row.orders ?? 0);
  const revenue = Number(row.revenue ?? 0);
  return { revenue, orders, units: Number(row.units_sold ?? 0), average_order: orders === 0 ? 0 : cents(revenue / orders) };
}

// Everything that comes from the business database, in ONE tenant
// transaction, so every panel sees the same data. `today` is a parameter so
// the tests can fix it.
export async function fillPanels(
  tx: Tx,
  scope: { orgId: string; userId: string },
  panels: PanelRequest[],
  period: ResolvedPeriod,
  today: Date,
): Promise<(PanelResult | null)[]> {
  const range: DateRange = { from: period.from, to: period.to };
  const results: (PanelResult | null)[] = [];
  for (const panel of panels) {
    switch (panel.kind) {
      case "kpis":
        results.push({
          kind: "kpis",
          title: `${period.label} against ${period.previous.label}`,
          current: kpis(await salesTotals(tx, scope.orgId, range)),
          previous: kpis(await salesTotals(tx, scope.orgId, period.previous)),
          previous_label: period.previous.label,
        });
        break;
      case "trend": {
        const rows = await salesSummary(tx, scope.orgId, { groupBy: "month", ...range, limit: 120 });
        results.push({
          kind: "trend",
          title: `Revenue by month, ${period.label}`,
          months: rows.map((row) => ({ month: String(row.month), revenue: Number(row.revenue), orders: Number(row.orders) })),
        });
        break;
      }
      case "ranking": {
        const rows = await salesSummary(tx, scope.orgId, { groupBy: panel.by, ...range, limit: panel.limit });
        results.push({
          kind: "ranking",
          title: `Top ${panel.limit} ${panel.by === "product" ? "products" : "customers"}, ${period.label}`,
          by: panel.by,
          rows: rows.map((row) => ({
            name: String(row[panel.by]),
            revenue: Number(row.revenue),
            orders: Number(row.orders),
            units: Number(row.units_sold),
          })),
        });
        break;
      }
      case "orders": {
        const page = await listOrders(tx, scope.orgId, { ...range, customerEmail: null, product: null }, panel.limit, null);
        results.push({
          kind: "orders",
          title: `Latest orders, ${period.label}`,
          orders: page.orders.map((order) => ({
            order_id: String(order.order_id),
            order_date: String(order.order_date),
            customer: String(order.customer),
            products: String(order.products),
            total: Number(order.total),
          })),
          more: page.nextCursor !== null,
        });
        break;
      }
      case "forecast": {
        const thisMonth = day(today).slice(0, 7);
        const forecast: Forecast = forecastFrom(await monthlyRevenue(tx, scope.orgId, thisMonth), panel.months);
        results.push({
          kind: "forecast",
          title: `Revenue forecast, next ${panel.months} month${panel.months === 1 ? "" : "s"} (estimate)`,
          history: forecast.ok ? forecast.history : [],
          forecast: forecast.ok ? forecast.forecast : [],
          note: forecast.ok ? null : forecast.reason,
        });
        break;
      }
      case "imports":
        results.push({ kind: "imports", title: "Your latest imports", imports: [...(await recentImports(tx, scope.orgId, scope.userId))] });
        break;
      case "reports":
        results.push({ kind: "reports", title: "Latest sales reports", reports: [...(await recentReports(tx, scope.orgId))] });
        break;
      case "draft":
        // Not in the database: the caller's own Durable Object fills it.
        results.push(null);
        break;
    }
  }
  return results;
}

// The draft panel, from the caller's own UserState (or why it couldn't open).
export function draftPanel(draft: Draft | null): PanelResult {
  return {
    kind: "draft",
    title: "Your draft order",
    customer: draft?.customerName ?? null,
    lines: draft ? draft.lines.map((line) => ({ product: line.product, quantity: line.quantity })) : [],
    last_submitted_order: draft?.lastOrderId ?? null,
    note: draft ? null : "Your draft couldn't be opened for this sign-in. Sign in again, then retry.",
  };
}

// ---------------------------------------------------------------------------
// The text answer: every number on the screen, so a client without widgets
// (or the model itself) gets the same dashboard in words.

function change(now: number, before: number): string {
  if (now === before) return "no change";
  if (before === 0) return "new (nothing the period before)";
  const percent = Math.round(((now - before) / before) * 1000) / 10;
  return `${percent > 0 ? "+" : ""}${percent}%`;
}

export function describeDashboard(dashboard: Dashboard): string {
  const unit = dashboard.currency ? `${dashboard.currency} ` : "";
  const lines = [`${dashboard.title} (${dashboard.period.label}, ${dashboard.period.from} to ${dashboard.period.to}):`];
  for (const panel of dashboard.panels) {
    lines.push("", `## ${panel.title}`);
    switch (panel.kind) {
      case "kpis": {
        const { current: c, previous: p } = panel;
        lines.push(
          `- Revenue: ${unit}${c.revenue} (${change(c.revenue, p.revenue)} on ${unit}${p.revenue})`,
          `- Orders: ${c.orders} (${change(c.orders, p.orders)} on ${p.orders})`,
          `- Units: ${c.units} (${change(c.units, p.units)} on ${p.units})`,
          `- Average order: ${unit}${c.average_order} (${change(c.average_order, p.average_order)} on ${unit}${p.average_order})`,
        );
        break;
      }
      case "trend":
        lines.push(...(panel.months.length ? panel.months.map((m) => `- ${m.month}: ${unit}${m.revenue}, ${m.orders} orders`) : ["No sales in this period."]));
        break;
      case "ranking":
        lines.push(...(panel.rows.length ? panel.rows.map((r, i) => `${i + 1}. ${r.name}: ${unit}${r.revenue}, ${r.orders} orders`) : ["No sales in this period."]));
        break;
      case "orders":
        lines.push(
          ...(panel.orders.length
            ? panel.orders.map((o) => `- ${o.order_id} on ${o.order_date}: ${o.customer}, ${o.products}, total ${unit}${o.total}`)
            : ["No orders in this period."]),
          ...(panel.more ? ["(More orders: list_orders with the same dates pages through them.)"] : []),
        );
        break;
      case "forecast":
        lines.push(
          ...(panel.note
            ? [panel.note]
            : [
                "ESTIMATE, not actual sales (a straight-line trend):",
                ...panel.forecast.map((m) => `- ${m.month}: about ${unit}${m.revenue} (estimate)`),
              ]),
        );
        break;
      case "draft":
        lines.push(
          panel.note ??
            (panel.lines.length
              ? `For ${panel.customer}: ` + panel.lines.map((l) => `${l.quantity} × ${l.product}`).join(", ")
              : `Empty.${panel.last_submitted_order ? ` The last draft became order ${panel.last_submitted_order}.` : ""}`),
        );
        break;
      case "imports":
        lines.push(
          ...(panel.imports.length
            ? panel.imports.map((i) => `- ${i.started}: ${i.status}, ${i.done} of ${i.total_rows} rows done, ${i.failed} failed (import ${i.import_id})`)
            : ["You haven't imported any orders."]),
        );
        break;
      case "reports":
        lines.push(
          ...(panel.reports.length
            ? panel.reports.map((r) => `- ${r.years}: ${r.status}, ${r.current_step} (report ${r.report_id})`)
            : ["No sales reports yet."]),
        );
        break;
    }
  }
  return lines.join("\n");
}
