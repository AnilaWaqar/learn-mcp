// Year-end sales reports (step 13): the Workflow's params, the database work
// each step does, and the pure merge of the pages into one report. The
// Workflow itself (src/report-workflow.ts) only orders these into named steps.
//
// Every function that touches Neon takes a Tx from the tenant router
// (src/tenant-db.ts), so row-level security keeps it to one company, in the
// shared or a dedicated database alike.
import { PlanIdSchema } from "./plans";
import * as z from "zod";
import type { Tx } from "./db";
import type { TenantEnvelope } from "./tenant";

// ---------------------------------------------------------------------------
// Limits

// Orders read per step. A page step returns small totals, not the orders, so
// its saved result stays far below the 1 MiB a step may return.
export const ORDERS_PER_PAGE = 100;
// At most 100 pages (10,000 orders) per report. A bigger year would need a
// paid plan's step budget anyway; the run says so instead of running on.
export const MAX_PAGES = 100;
// How many products and customers the report ranks.
export const TOP_N = 10;
export const FIRST_YEAR = 2000;
// The most calendar years one report may cover (step 14).
export const MAX_YEARS = 3;

// ---------------------------------------------------------------------------
// The Workflow's params: one Zod schema for the type the tool sends and the
// check the Workflow makes before it does anything.

export const ReportParams = z.strictObject({
  // The step 7 tenant envelope, from the verified token of whoever started
  // the report. Never from tool input.
  envelope: z.strictObject({
    orgId: z.string().min(1).max(100),
    userId: z.string().min(1).max(100),
    requestId: z.string().min(1).max(100),
  }),
  // Also the Workflow instance's id.
  reportId: z.uuid(),
  year: z.number().int().min(FIRST_YEAR).max(2100),
  // How many calendar years, from `year` on (step 14). Runs started before
  // step 14 (and start_sales_report) carry none: one year.
  years: z.number().int().min(1).max(MAX_YEARS).default(1),
  // The two-call fallback (a client without Tasks or form elicitation)
  // already asked the user and got confirm: true, so the run doesn't ask again.
  confirmed: z.boolean().default(false),
  // Step 20: the company's plan when the report was started. The run stops if
  // the company has since moved to a lower plan (a cancellation). Runs
  // started before step 20 carry none and aren't checked.
  plan: PlanIdSchema.optional(),
});
// What a tool sends (years and confirmed may be left out); the run reads the
// parsed value, with the defaults filled in.
export type ReportParams = z.input<typeof ReportParams>;

// ---------------------------------------------------------------------------
// The report row

export const REPORT_STATUSES = [
  "building",
  "waiting_for_year_end",
  "awaiting_confirmation",
  "awaiting_approval",
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

// The statuses a run is still working in. Its writes move the row only out
// of these, so a step that runs twice can't undo a later status.
// awaiting_confirmation (step 14) counts as in progress: the run hasn't read
// anything yet, and moves on (or ends) from there.
const IN_PROGRESS: ReportStatus[] = ["building", "waiting_for_year_end", "awaiting_confirmation"];

export interface ReportRecord {
  reportId: string;
  requestedBy: string;
  year: number;
  status: ReportStatus;
  currentStep: string;
  report: SalesReport | null;
  refusedReason: string | null;
  approvedBy: string | null; // the admin whose approval published it
  years: number; // calendar years covered, from `year` on (step 14)
  plannedOrders: number | null; // counted before reading; null until then
  // When the row was made and last changed (step 14): the task's createdAt
  // and lastUpdatedAt, so tasks/get needs no store of its own.
  createdAt: Date;
  updatedAt: Date;
}

// The start tool records the row before it starts the run, so the run (and
// get_report_status) always has a row to find.
export async function recordReport(tx: Tx, envelope: TenantEnvelope, reportId: string, year: number, years = 1): Promise<void> {
  await tx`
    INSERT INTO public.sales_reports (org_id, report_id, requested_by, request_id, year, years)
    VALUES (${envelope.orgId}, ${reportId}, ${envelope.userId}, ${envelope.requestId}, ${year}, ${years})`;
}

// The statuses that mean "this report is still going": a second start for
// the same year returns this one instead of building it twice.
const ACTIVE: ReportStatus[] = ["building", "waiting_for_year_end", "awaiting_confirmation", "awaiting_approval"];

// Starts a report for one company and year, or returns the one already going.
// The advisory lock (per company and year, released at COMMIT) makes two
// starts at the same moment take turns, so they can't both insert a row.
export async function startOrFindReport(
  tx: Tx,
  envelope: TenantEnvelope,
  year: number,
  newReportId: string,
  years = 1,
): Promise<{ reportId: string; status: ReportStatus; existing: boolean }> {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${`reports:${envelope.orgId}:${year}:${years}`}))`;
  // The same first year AND the same number of years: 2024 alone and
  // 2024 to 2025 are different reports.
  const [active] = await tx<{ report_id: string; status: ReportStatus }[]>`
    SELECT report_id, status
    FROM public.sales_reports
    WHERE org_id = ${envelope.orgId} AND year = ${year} AND years = ${years} AND status = ANY(${ACTIVE}::text[])
    ORDER BY created_at DESC
    LIMIT 1`;
  if (active) return { reportId: active.report_id, status: active.status, existing: true };
  await recordReport(tx, envelope, newReportId, year, years);
  return { reportId: newReportId, status: "building", existing: false };
}

export async function findReport(tx: Tx, orgId: string, reportId: string): Promise<ReportRecord | null> {
  const [row] = await tx<
    {
      requested_by: string;
      year: number;
      status: ReportStatus;
      current_step: string;
      report: SalesReport | null;
      refused_reason: string | null;
      approved_by: string | null;
      years: number;
      planned_orders: number | null;
      created_at: Date;
      updated_at: Date;
    }[]
  >`
    SELECT requested_by, year, status, current_step, report, refused_reason, approved_by, years, planned_orders, created_at, updated_at
    FROM public.sales_reports
    WHERE org_id = ${orgId} AND report_id = ${reportId}`;
  return row
    ? {
        reportId,
        requestedBy: row.requested_by,
        year: row.year,
        status: row.status,
        currentStep: row.current_step,
        report: row.report,
        refusedReason: row.refused_reason,
        approvedBy: row.approved_by,
        years: row.years,
        plannedOrders: row.planned_orders,
        createdAt: new Date(row.created_at),
        updatedAt: new Date(row.updated_at),
      }
    : null;
}

// Records which step the run is on, for get_report_status. Running it twice
// writes the same words again. It only touches a run still in progress, and
// the first step after the year-end wait moves the row back to "building".
export async function markStep(tx: Tx, orgId: string, reportId: string, step: string, status: "building" | "waiting_for_year_end" = "building"): Promise<void> {
  await tx`
    UPDATE public.sales_reports
    SET current_step = ${step}, status = ${status}, updated_at = now()
    WHERE org_id = ${orgId} AND report_id = ${reportId} AND status = ANY(${IN_PROGRESS}::text[])`;
}

// Ends a run that can't go on: refused (someone lost the right), failed (a
// step kept failing) or, from prompt 5, expired. Only a run still in progress
// is ended, so running it twice, or after the report was saved, changes
// nothing.
export async function endReport(
  tx: Tx,
  orgId: string,
  reportId: string,
  // expired (step 14): nobody confirmed a report's size in time.
  status: "refused" | "failed" | "expired",
  reason: string,
): Promise<void> {
  await tx`
    UPDATE public.sales_reports
    SET status = ${status}, refused_reason = ${reason.slice(0, 300)}, current_step = ${status}, updated_at = now()
    WHERE org_id = ${orgId} AND report_id = ${reportId} AND status = ANY(${IN_PROGRESS}::text[])`;
}

// Saves the finished totals and moves the run on to wait for approval.
// The WHERE makes it safe to run twice: the second time the row is no longer
// in progress, so nothing changes, and the row keeps the totals saved the
// first time. Returns the row's status afterwards.
export async function saveReport(tx: Tx, orgId: string, reportId: string, report: SalesReport): Promise<ReportStatus | null> {
  await tx`
    UPDATE public.sales_reports
    SET report = ${tx.json(report as unknown as Parameters<typeof tx.json>[0])},
        status = 'awaiting_approval',
        current_step = 'saved: waiting for an admin to approve',
        updated_at = now()
    WHERE org_id = ${orgId} AND report_id = ${reportId} AND status = ANY(${IN_PROGRESS}::text[])`;
  const [row] = await tx<{ status: ReportStatus }[]>`
    SELECT status FROM public.sales_reports WHERE org_id = ${orgId} AND report_id = ${reportId}`;
  return row?.status ?? null;
}

// ---------------------------------------------------------------------------
// Counting, confirming and cancelling (step 14)

// The first and last day a report covers.
export function reportRange(year: number, years: number): { from: string; to: string } {
  return { from: `${year}-01-01`, to: `${year + years - 1}-12-31` };
}

// How many orders the report will read: the size the user confirms, and the
// "page 2 of 4" in the progress line. Only reads.
export async function countOrders(tx: Tx, orgId: string, year: number, years: number): Promise<number> {
  const { from, to } = reportRange(year, years);
  const [row] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM public.orders
    WHERE org_id = ${orgId} AND order_date BETWEEN ${from}::date AND ${to}::date`;
  return row?.n ?? 0;
}

// Records the count and, for a report that needs it, moves the row to
// awaiting_confirmation. The same count and status every time, and only a run
// still in progress is touched, so it's safe to run twice.
export async function recordPlan(tx: Tx, orgId: string, reportId: string, plannedOrders: number, ask: boolean): Promise<void> {
  const step = ask ? `counted ${plannedOrders} orders: waiting for you to confirm the size` : `counted ${plannedOrders} orders`;
  await tx`
    UPDATE public.sales_reports
    SET planned_orders = ${plannedOrders},
        status = CASE WHEN ${ask} THEN 'awaiting_confirmation' ELSE status END,
        current_step = ${step}, updated_at = now()
    WHERE org_id = ${orgId} AND report_id = ${reportId} AND status = ANY(${IN_PROGRESS}::text[])`;
}

// The event tasks/update sends to a run waiting for the size to be confirmed.
// Its payload says WHO answered, taken by the server from the verified token;
// the run checks it is the person who started the report, and that they are
// still a member, before it acts on the answer.
export const CONFIRMATION_EVENT = "report-confirmation";
export const ConfirmationPayload = z.strictObject({
  userId: z.string().min(1).max(100),
  requestId: z.string().min(1).max(100),
  confirmed: z.boolean(),
});
export type ConfirmationPayload = z.infer<typeof ConfirmationPayload>;
// How long a run waits for the answer before it ends as expired.
export const CONFIRMATION_TIMEOUT = "7 days";

// Statuses a cancel may end: anything not finished yet.
const CANCELLABLE: ReportStatus[] = ["building", "waiting_for_year_end", "awaiting_confirmation", "awaiting_approval"];

// Ends a report as cancelled, with the reason. Only an unfinished report is
// changed, so cancelling twice, or after it was published, changes nothing.
// Returns the row's status afterwards (null if there's no such row).
export async function cancelReport(tx: Tx, orgId: string, reportId: string, reason: string): Promise<ReportStatus | null> {
  await tx`
    UPDATE public.sales_reports
    SET status = 'cancelled', refused_reason = ${reason.slice(0, 300)}, current_step = 'cancelled', updated_at = now()
    WHERE org_id = ${orgId} AND report_id = ${reportId} AND status = ANY(${CANCELLABLE}::text[])`;
  const [row] = await tx<{ status: ReportStatus }[]>`
    SELECT status FROM public.sales_reports WHERE org_id = ${orgId} AND report_id = ${reportId}`;
  return row?.status ?? null;
}

// ---------------------------------------------------------------------------
// Approval and publishing (prompt 5)

// The event approve_report sends to a waiting run. Its type is fixed; its
// payload says WHO approved, taken by the tool from the verified token. The
// run checks it with this schema before trusting it.
export const APPROVAL_EVENT = "report-approval";
export const ApprovalPayload = z.strictObject({
  approverId: z.string().min(1).max(100),
  requestId: z.string().min(1).max(100),
});
export type ApprovalPayload = z.infer<typeof ApprovalPayload>;

// How long a saved report waits for an admin. A week covers a weekend and a
// holiday; after it the report expires and has to be started again, so an
// old, forgotten report is never published by surprise months later.
export const APPROVAL_TIMEOUT = "7 days";

// Ends a report that was waiting for approval: refused (someone lost the
// right before it could be published) or expired (no approval in time).
// Only a report still awaiting approval is changed, so running it twice, or
// after it was published, changes nothing.
export async function closeAwaiting(tx: Tx, orgId: string, reportId: string, status: "refused" | "expired", reason: string): Promise<void> {
  await tx`
    UPDATE public.sales_reports
    SET status = ${status}, refused_reason = ${reason.slice(0, 300)}, current_step = ${status}, updated_at = now()
    WHERE org_id = ${orgId} AND report_id = ${reportId} AND status = 'awaiting_approval'`;
}

// Publishes a saved report, recording who approved it. Moves the row only
// from awaiting_approval, so a second run keeps the first approval's names
// and times. Returns the row's status afterwards.
export async function publishReport(tx: Tx, orgId: string, reportId: string, approverId: string): Promise<ReportStatus | null> {
  await tx`
    UPDATE public.sales_reports
    SET status = 'published', approved_by = ${approverId}, approved_at = now(), published_at = now(),
        current_step = 'published', updated_at = now()
    WHERE org_id = ${orgId} AND report_id = ${reportId} AND status = 'awaiting_approval'`;
  const [row] = await tx<{ status: ReportStatus }[]>`
    SELECT status FROM public.sales_reports WHERE org_id = ${orgId} AND report_id = ${reportId}`;
  return row?.status ?? null;
}

// ---------------------------------------------------------------------------
// Reading the year's orders, one page per step

// Where the previous page stopped: its last order, in (order_date, order_id)
// order. "Orders after this one" (keyset paging) stays right even if an order
// is added between two pages, unlike "skip the first 100".
export interface PageCursor {
  date: string; // YYYY-MM-DD
  orderId: string;
}

// Money is counted in whole cents, so adding the pages up never gains or loses
// a fraction of a cent the way adding floating-point amounts can.
export interface PageTotals {
  orders: number;
  units: number;
  revenueCents: number;
  months: { year: number; month: number; orders: number; units: number; revenueCents: number }[];
  products: { productId: number; name: string; units: number; revenueCents: number }[];
  customers: { customerId: number; name: string; email: string; orders: number; revenueCents: number }[];
  nextCursor: PageCursor | null;
}

// One page of the year's orders, summed in SQL. Only reads, so running it
// again returns the same totals (unless orders changed in between, and then
// only the latest read is kept by the Workflow).
export async function readOrdersPage(tx: Tx, orgId: string, year: number, after: PageCursor | null, years = 1): Promise<PageTotals> {
  const { from, to } = reportRange(year, years);
  // The page: up to ORDERS_PER_PAGE orders after the cursor, oldest first.
  // One more is asked for, to know whether there's a next page.
  const page = await tx<{ order_id: string; order_date: string }[]>`
    SELECT order_id, to_char(order_date, 'YYYY-MM-DD') AS order_date
    FROM public.orders
    WHERE org_id = ${orgId}
      AND order_date BETWEEN ${from}::date AND ${to}::date
      AND (${after?.date ?? null}::date IS NULL OR (order_date, order_id) > (${after?.date ?? null}::date, ${after?.orderId ?? null}::text))
    ORDER BY order_date, order_id
    LIMIT ${ORDERS_PER_PAGE + 1}`;
  const hasMore = page.length > ORDERS_PER_PAGE;
  const orders = page.slice(0, ORDERS_PER_PAGE);
  const ids = orders.map((order) => order.order_id);
  const last = orders.at(-1);
  const empty: PageTotals = { orders: 0, units: 0, revenueCents: 0, months: [], products: [], customers: [], nextCursor: null };
  if (ids.length === 0) return empty;

  // By year and month: a report may cover more than one year (step 14).
  const months = await tx<{ year: number; month: number; orders: number; units: number; revenue_cents: number }[]>`
    SELECT extract(year FROM o.order_date)::int                         AS year,
           extract(month FROM o.order_date)::int                        AS month,
           count(DISTINCT o.order_id)::int                               AS orders,
           coalesce(sum(oi.quantity), 0)::int                            AS units,
           coalesce(round(sum(oi.quantity * oi.unit_price) * 100), 0)::int AS revenue_cents
    FROM public.orders AS o
    JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = ${orgId} AND o.order_id = ANY(${ids}::text[])
    GROUP BY 1, 2`;
  const products = await tx<{ product_id: number; name: string; units: number; revenue_cents: number }[]>`
    SELECT p.product_id, p.name,
           sum(oi.quantity)::int                                AS units,
           round(sum(oi.quantity * oi.unit_price) * 100)::int  AS revenue_cents
    FROM public.order_items AS oi
    JOIN public.products AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    WHERE oi.org_id = ${orgId} AND oi.order_id = ANY(${ids}::text[])
    GROUP BY p.product_id, p.name`;
  const customers = await tx<{ customer_id: number; name: string; email: string; orders: number; revenue_cents: number }[]>`
    SELECT c.customer_id, c.name, c.email,
           count(DISTINCT o.order_id)::int                     AS orders,
           round(sum(oi.quantity * oi.unit_price) * 100)::int AS revenue_cents
    FROM public.orders AS o
    JOIN public.customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = ${orgId} AND o.order_id = ANY(${ids}::text[])
    GROUP BY c.customer_id, c.name, c.email`;

  return {
    // Counted from the order lines, the same way salesTotals (src/sales.ts)
    // counts, so the report and get_sales_summary agree.
    orders: months.reduce((sum, m) => sum + m.orders, 0),
    units: months.reduce((sum, m) => sum + m.units, 0),
    revenueCents: months.reduce((sum, m) => sum + m.revenue_cents, 0),
    months: months.map((m) => ({ year: m.year, month: m.month, orders: m.orders, units: m.units, revenueCents: m.revenue_cents })),
    products: products.map((p) => ({ productId: p.product_id, name: p.name, units: p.units, revenueCents: p.revenue_cents })),
    customers: customers.map((c) => ({ customerId: c.customer_id, name: c.name, email: c.email, orders: c.orders, revenueCents: c.revenue_cents })),
    nextCursor: hasMore && last ? { date: last.order_date, orderId: last.order_id } : null,
  };
}

// The company's currency, for the report's heading. Falls back to USD, the
// demo company's, when the company has no settings row yet.
export async function companyCurrency(tx: Tx, orgId: string): Promise<string> {
  const [row] = await tx<{ currency: string }[]>`
    SELECT currency FROM public.company_settings WHERE org_id = ${orgId}`;
  return row?.currency ?? "USD";
}

// ---------------------------------------------------------------------------
// The report: the pages merged, in plain TypeScript

export interface SalesReport {
  year: number;
  // Step 14: how many years, from `year` on. Reports saved by step 13 have
  // no `years` (one year), and their months no `year` (that year).
  years?: number;
  currency: string;
  orders: number;
  units: number;
  revenue: number;
  months: { year?: number; month: number; orders: number; units: number; revenue: number }[]; // 12 a year, oldest first
  topProducts: { name: string; units: number; revenue: number }[];
  topCustomers: { name: string; email: string; orders: number; revenue: number }[];
  pages: number;
}

const toMoney = (cents: number) => cents / 100;

// Adds the pages up. Pure: the same pages always give the same report, so the
// "compute totals" step is safe to run again. Ties are broken by name, so the
// ranking never depends on the order the pages came back in.
export function mergePages(year: number, currency: string, pages: PageTotals[], years = 1): SalesReport {
  const months = Array.from({ length: 12 * years }, (_, i) => ({ year: year + Math.floor(i / 12), month: (i % 12) + 1, orders: 0, units: 0, revenueCents: 0 }));
  const products = new Map<number, { name: string; units: number; revenueCents: number }>();
  const customers = new Map<number, { name: string; email: string; orders: number; revenueCents: number }>();

  for (const page of pages) {
    for (const m of page.months) {
      const month = months[(m.year - year) * 12 + m.month - 1];
      if (!month) continue;
      month.orders += m.orders;
      month.units += m.units;
      month.revenueCents += m.revenueCents;
    }
    for (const p of page.products) {
      const total = products.get(p.productId) ?? { name: p.name, units: 0, revenueCents: 0 };
      total.units += p.units;
      total.revenueCents += p.revenueCents;
      products.set(p.productId, total);
    }
    // An order is on exactly one page, so a customer's orders add up exactly.
    for (const c of page.customers) {
      const total = customers.get(c.customerId) ?? { name: c.name, email: c.email, orders: 0, revenueCents: 0 };
      total.orders += c.orders;
      total.revenueCents += c.revenueCents;
      customers.set(c.customerId, total);
    }
  }

  const byRevenue = <T extends { revenueCents: number; name: string }>(a: T, b: T) =>
    b.revenueCents - a.revenueCents || a.name.localeCompare(b.name);

  return {
    year,
    years,
    currency,
    orders: months.reduce((sum, m) => sum + m.orders, 0),
    units: months.reduce((sum, m) => sum + m.units, 0),
    revenue: toMoney(months.reduce((sum, m) => sum + m.revenueCents, 0)),
    months: months.map((m) => ({ year: m.year, month: m.month, orders: m.orders, units: m.units, revenue: toMoney(m.revenueCents) })),
    topProducts: [...products.values()]
      .sort(byRevenue)
      .slice(0, TOP_N)
      .map((p) => ({ name: p.name, units: p.units, revenue: toMoney(p.revenueCents) })),
    topCustomers: [...customers.values()]
      .sort(byRevenue)
      .slice(0, TOP_N)
      .map((c) => ({ name: c.name, email: c.email, orders: c.orders, revenue: toMoney(c.revenueCents) })),
    pages: pages.length,
  };
}

// ---------------------------------------------------------------------------
// Time, worked out once inside the first step so a replay sees the same value

// A report for the year still running waits until 1 January of the next year
// (UTC) before it reads anything; a past year starts at once. Null means no wait.
export function yearEndWait(year: number, now: Date): string | null {
  const thisYear = now.getUTCFullYear();
  if (year < thisYear) return null;
  return new Date(Date.UTC(year + 1, 0, 1)).toISOString();
}
