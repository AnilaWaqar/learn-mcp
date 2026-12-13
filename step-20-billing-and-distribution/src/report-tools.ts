// The report tools (step 13): start_sales_report starts a generate_sales_report
// Workflow run and answers at once; get_report_status reads where it has got
// to; approve_report (admins only) sends the approval event the run waits
// for before it publishes. The run itself is src/report-workflow.ts.
//
// Company scope: both tools read and write sales_reports through the tenant
// router, so row-level security shows only the caller's company. The run's
// params carry the tenant envelope from the verified token. No tool takes a
// company or user id, and get_report_status looks up the row FIRST: another
// company's report id is "not found", and its Workflow run is never asked.
//
// Step 14 adds the same job as an MCP task (the io.modelcontextprotocol/tasks
// extension, 2026-07-28): generate_sales_report answers a client that declared
// Tasks with a task handle at once, and tasks/get reads the task's state. The
// handle IS the report id, which is also the Workflow instance id, so the
// report row (under row-level security) is the task's record: no task store.
// A client without Tasks (Claude and ChatGPT today) gets an ordinary result
// and keeps using get_report_status, so nothing breaks for it.
import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { forbidden } from "./company-tools";
import { confirmationTokenInput, declaredFormElicitation, type Confirmer } from "./confirm";
import { safeErrorFields, toolError, withDatabase } from "./errors";
import { span } from "./observability";
import { REPORT_WORKFLOW } from "./report-workflow";
import {
  APPROVAL_EVENT,
  type ApprovalPayload,
  cancelReport,
  CONFIRMATION_EVENT,
  type ConfirmationPayload,
  countOrders,
  endReport,
  findReport,
  FIRST_YEAR,
  MAX_YEARS,
  ORDERS_PER_PAGE,
  REPORT_STATUSES,
  startOrFindReport,
  type ReportParams,
  type ReportRecord,
  type ReportStatus,
  type SalesReport,
} from "./reports";
import { tenantEnvelope, type TenantContext } from "./tenant";
import type { TenantRunner } from "./tenant-db";
import { UNTRUSTED_NOTE } from "./untrusted";
import { planLimitError, type PlanGuard } from "./plan-meter";
import { LARGE_SHARE, PLANS, REPORT_MONTHS_PER_YEAR, type PlanId } from "./plans";
import type { InputRequiredResult } from "@modelcontextprotocol/server";
import { WIDGETS } from "./widgets";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// What the Workflow engine says about a run. "unknown" when the engine has no
// record of it (finished runs are kept for 3 days on the Free plan).
const RUN_STATUSES = ["queued", "running", "paused", "errored", "terminated", "complete", "waiting", "waitingForPause", "unknown"] as const;
type RunStatus = (typeof RUN_STATUSES)[number];

// A short summary of a saved report: small enough for the model's context.
const summarySchema = z.object({
  currency: z.string(),
  revenue: z.number(),
  orders: z.number(),
  units: z.number(),
  best_month: z.object({ month: z.string(), revenue: z.number() }).nullable(),
  top_products: z.array(z.object({ name: z.string(), units: z.number(), revenue: z.number() })),
  top_customers: z.array(z.object({ name: z.string(), orders: z.number(), revenue: z.number() })),
  // Every month's revenue, oldest first (step 14): the TaskStatus widget's
  // bars. 12 a year, so at most 36: still small.
  months: z.array(z.object({ label: z.string(), orders: z.number(), revenue: z.number() })),
});
type ReportSummary = z.infer<typeof summarySchema>;

const statusSchema = z.object({
  report_id: z.string(),
  year: z.number(),
  // Step 14: how many years from `year` on, and the orders counted before
  // reading them (null until the run has counted).
  years: z.number(),
  planned_orders: z.number().nullable(),
  status: z.enum(REPORT_STATUSES),
  current_step: z.string(),
  run_status: z.enum(RUN_STATUSES),
  finished: z.boolean(),
  started_by_you: z.boolean(),
  error: z.string().nullable(),
  summary: summarySchema.nullable(),
});


// What start_sales_report (and generate_sales_report without Tasks) answers.
const startedSchema = z.object({
  report_id: z.string(),
  year: z.number(),
  status: z.enum(REPORT_STATUSES),
  existing: z.boolean(),
});

function summarize(report: SalesReport): ReportSummary {
  const best = report.months.reduce<SalesReport["months"][number] | null>(
    (top, month) => (month.revenue > 0 && (!top || month.revenue > top.revenue) ? month : top),
    null,
  );
  return {
    currency: report.currency,
    revenue: report.revenue,
    orders: report.orders,
    units: report.units,
    // A report of more than one year names the year too: "March 2024".
    best_month: best
      ? { month: `${MONTHS[best.month - 1] ?? String(best.month)}${(report.years ?? 1) > 1 ? ` ${best.year ?? report.year}` : ""}`, revenue: best.revenue }
      : null,
    // The top 3 of each list; the saved report keeps the top 10.
    top_products: report.topProducts.slice(0, 3),
    top_customers: report.topCustomers.slice(0, 3).map((c) => ({ name: c.name, orders: c.orders, revenue: c.revenue })),
    months: report.months.map((m) => ({
      label: `${(MONTHS[m.month - 1] ?? String(m.month)).slice(0, 3)} ${m.year ?? report.year}`,
      orders: m.orders,
      revenue: m.revenue,
    })),
  };
}

// The engine's view of the run. A run the engine can't find (too old, or never
// started) isn't an error for the tool: the row still says what happened.
async function runStatusOf(workflow: Workflow<ReportParams>, reportId: string): Promise<RunStatus> {
  try {
    const status = await span("workflow.status", { workflow: REPORT_WORKFLOW }, async () => (await (await workflow.get(reportId)).status()).status);
    return (RUN_STATUSES as readonly string[]).includes(status) ? (status as RunStatus) : "unknown";
  } catch {
    return "unknown";
  }
}

// What to tell the model next, for each status.
function nextStep(record: ReportRecord, runStatus: RunStatus): string {
  switch (record.status) {
    case "building":
      return runStatus === "errored" || runStatus === "terminated"
        ? "The run stopped before it could save the report. Start the report again with start_sales_report."
        : "Still building: check again in a few seconds.";
    case "waiting_for_year_end":
      return `Waiting for ${record.year} to end; it will be built on 1 January ${record.year + 1} (UTC). Nothing needs doing until then.`;
    case "awaiting_confirmation":
      return (
        `It covers ${record.years} years (${record.plannedOrders ?? "?"} orders) and waits for the person who started it ` +
        "to confirm the size. A client with Tasks answers the task's form; otherwise start it again with " +
        "generate_sales_report and confirm: true."
      );
    case "cancelled":
      return `Cancelled: ${record.refusedReason ?? "it was cancelled"}.`;
    case "awaiting_approval":
      return "Built and saved. It now waits for a company admin to approve it with approve_report before it's published (it expires after 7 days without approval).";
    case "published":
      return "Approved and published.";
    case "refused":
      return `Refused: ${record.refusedReason ?? "someone lost the right to it"}.`;
    case "expired":
      return "No admin approved it in time. Start the report again if it's still needed.";
    case "failed":
      return `Failed: ${record.refusedReason ?? "a step kept failing"}. Start the report again with start_sales_report.`;
  }
}

function money(value: number, currency: string): string {
  return `${currency} ${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// "2025", or "2024 to 2025" for a report of more than one year.
function yearsLabel(year: number, years: number): string {
  return years > 1 ? `${year} to ${year + years - 1}` : String(year);
}

// What get_report_status shows for one report: the structured result and the
// text for the model. tasks/get reuses it, so a completed task's result is
// exactly what get_report_status would have answered.
function reportView(record: ReportRecord, runStatus: RunStatus, userId: string) {
  const stopped = record.status === "building" && (runStatus === "errored" || runStatus === "terminated");
  const summary = record.report ? summarize(record.report) : null;
  // The error is always our own words (the row's reason), never the
  // engine's raw error, which could carry database details.
  const error = stopped
    ? "the run stopped before it could save the report"
    : record.status === "refused" || record.status === "failed" || record.status === "expired" || record.status === "cancelled"
      ? record.refusedReason
      : null;
  const result: z.infer<typeof statusSchema> = {
    report_id: record.reportId,
    year: record.year,
    years: record.years,
    planned_orders: record.plannedOrders,
    status: record.status,
    current_step: record.currentStep,
    run_status: runStatus,
    finished: record.status !== "building" && record.status !== "waiting_for_year_end" && record.status !== "awaiting_confirmation",
    started_by_you: record.requestedBy === userId,
    error,
    summary,
  };

  const lines = [`Report ${record.reportId} (${yearsLabel(record.year, record.years)}): ${record.status.replaceAll("_", " ")}. Current step: ${record.currentStep}.`];
  if (summary) {
    lines.push(
      `Revenue ${money(summary.revenue, summary.currency)} from ${summary.orders} orders (${summary.units} units).` +
        (summary.best_month ? ` Best month: ${summary.best_month.month} (${money(summary.best_month.revenue, summary.currency)}).` : ""),
    );
    if (summary.top_products.length > 0) lines.push(`Top products: ${summary.top_products.map((p) => `${p.name} (${money(p.revenue, summary.currency)})`).join(", ")}.`);
    if (summary.top_customers.length > 0) lines.push(`Top customers: ${summary.top_customers.map((c) => `${c.name} (${money(c.revenue, summary.currency)})`).join(", ")}.`);
  }
  lines.push(nextStep(record, runStatus));
  return { result, text: lines.join("\n"), stopped };
}

// ---------------------------------------------------------------------------
// The Tasks extension (step 14)

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

// How long a client may count on the task: 7 days of waiting for approval
// plus a day's margin. And how often to poll: a run reads a year in seconds.
export const TASK_TTL_MS = 8 * 24 * 60 * 60 * 1000;
export const TASK_POLL_INTERVAL_MS = 5000;

// The 2026-07-28 shapes (ext-tasks schema.ts). The SDK's own task schemas are
// the older 2025-11-25 ones (ttl, pollInterval, a nested "task"), so we keep
// our own, in Zod like every other schema here.
const taskFields = {
  taskId: z.string(),
  statusMessage: z.string().optional(),
  createdAt: z.iso.datetime(),
  lastUpdatedAt: z.iso.datetime(),
  ttlMs: z.number().int().nullable(),
  pollIntervalMs: z.number().int().optional(),
};
// The saved report as the task's result carries it (step 14, prompt 4): every
// month and the top 10 products and customers, on top of the summary.
const savedReportSchema = z.object({
  year: z.number(),
  years: z.number().optional(),
  currency: z.string(),
  orders: z.number(),
  units: z.number(),
  revenue: z.number(),
  months: z.array(z.object({ year: z.number().optional(), month: z.number(), orders: z.number(), units: z.number(), revenue: z.number() })),
  topProducts: z.array(z.object({ name: z.string(), units: z.number(), revenue: z.number() })),
  topCustomers: z.array(z.object({ name: z.string(), email: z.string(), orders: z.number(), revenue: z.number() })),
  pages: z.number(),
});
// The final CallToolResult, inlined once the task is completed: what
// get_report_status answers, plus the saved report itself.
const callToolResultSchema = z.object({
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
  structuredContent: statusSchema.extend({ report: savedReportSchema.nullable() }),
  isError: z.boolean().optional(),
});

// The one question a report task ever asks: confirm the size of a report of
// more than one year. The key is never reused: a task asks it at most once.
export const CONFIRM_KEY = "confirm-size";
// An elicitation/create request in form mode: a flat schema with one required
// choice, yes or no. Not a checkbox: in claude.ai a checkbox that starts
// unticked was sent back as "no" when the form was simply submitted.
const confirmRequestSchema = z.object({
  method: z.literal("elicitation/create"),
  params: z.object({
    mode: z.literal("form"),
    message: z.string(),
    requestedSchema: z.object({
      type: z.literal("object"),
      properties: z.record(
        z.string(),
        z.object({
          type: z.literal("string"),
          title: z.string(),
          description: z.string(),
          oneOf: z.array(z.object({ const: z.enum(["yes", "no"]), title: z.string() })),
        }),
      ),
      required: z.array(z.string()),
    }),
  }),
});
// What tasks/get returns: one variant per status. "failed" is never used: it
// is only for a JSON-RPC error, and every way a report ends is a tool result.
export const getTaskResultSchema = z.discriminatedUnion("status", [
  z.object({ ...taskFields, status: z.literal("working") }),
  z.object({ ...taskFields, status: z.literal("input_required"), inputRequests: z.record(z.string(), confirmRequestSchema) }),
  z.object({ ...taskFields, status: z.literal("completed"), result: callToolResultSchema }),
  z.object({ ...taskFields, status: z.literal("cancelled") }),
]);
export type ReportTask = z.infer<typeof getTaskResultSchema>;
// The answer to tools/call when the server makes it a task.
const createTaskResultSchema = z.object({ ...taskFields, resultType: z.literal("task"), status: z.literal("working") });

// The form for a report waiting in awaiting_confirmation: it states the size.
function confirmRequest(record: ReportRecord): z.infer<typeof confirmRequestSchema> {
  const orders = record.plannedOrders ?? 0;
  const pages = Math.max(1, Math.ceil(orders / ORDERS_PER_PAGE));
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message:
        `This sales report covers ${record.years} years (${yearsLabel(record.year, record.years)}): ${orders} orders, ` +
        `read in ${pages} page${pages === 1 ? "" : "s"}. Build it? Once built, it waits for a company admin's approval.`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "string",
            title: "Build this report?",
            description: "Yes builds it; no cancels the report.",
            oneOf: [
              { const: "yes", title: "Yes, build it" },
              { const: "no", title: "No, cancel it" },
            ],
          },
        },
        required: ["confirm"],
      },
    },
  };
}

// Did THIS request declare the Tasks extension? There is no handshake in
// 2026-07-28, so a client says it per request, in _meta. A request that
// didn't must never get a task back (spec).
// The SDK types the lifted _meta envelope as an empty object (it's wire-only),
// so the one part we need is read through a small schema instead of a cast.
const declaredExtensions = z.object({
  [CLIENT_CAPABILITIES_META_KEY]: z.object({ extensions: z.record(z.string(), z.unknown()).optional() }).optional(),
});
export function declaredTasks(ctx: ServerContext): boolean {
  const parsed = declaredExtensions.safeParse(ctx.mcpReq.envelope ?? {});
  return parsed.success && parsed.data[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[TASKS_EXTENSION] !== undefined;
}

// Whether a client can answer a form (a task may only ask then) is
// declaredFormElicitation, in src/confirm.ts.
export { declaredFormElicitation };

// The task for a report, from its row and its run (the table in NOTES.md).
// While it's building, waiting for the year to end or waiting for an admin,
// it's "working" and statusMessage says what it waits for (the progress line
// the run writes, "reading orders, page 2 of about 4"). Waiting for its
// starter to confirm the size, it's "input_required" with the form. Once
// published it's "completed", with get_report_status's answer and the saved
// report as the result. Refused, expired, failed or a stopped run is also
// "completed", with isError: true: "failed" is only for a JSON-RPC error
// (spec). Cancelled is "cancelled", with the reason.
export function taskFor(record: ReportRecord, runStatus: RunStatus, userId: string): ReportTask {
  const base = {
    taskId: record.reportId,
    createdAt: record.createdAt.toISOString(),
    lastUpdatedAt: record.updatedAt.toISOString(),
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };
  const view = reportView(record, runStatus, userId);
  if (!view.stopped && record.status === "awaiting_confirmation") {
    return {
      ...base,
      status: "input_required",
      statusMessage: `Waiting for you to confirm the size: ${record.plannedOrders ?? 0} orders over ${record.years} years.`,
      inputRequests: { [CONFIRM_KEY]: confirmRequest(record) },
    };
  }
  if (record.status === "cancelled") {
    return { ...base, status: "cancelled", statusMessage: `Cancelled: ${record.refusedReason ?? "it was cancelled"}.` };
  }
  const working = !view.stopped && (record.status === "building" || record.status === "waiting_for_year_end" || record.status === "awaiting_approval");
  if (working) {
    return { ...base, status: "working", statusMessage: `${record.currentStep}. ${nextStep(record, runStatus)}` };
  }
  const isError = record.status !== "published";
  return {
    ...base,
    status: "completed",
    statusMessage: isError ? `Ended without a published report: ${view.result.error ?? record.status}.` : "Approved and published.",
    // The finished report names top customers and products (text people
    // typed), so this result is marked untrusted like the tools that return
    // the same report (src/untrusted.ts; step 16). The note is in its text.
    result: {
      content: [
        { type: "text", text: view.text },
        { type: "text", text: UNTRUSTED_NOTE },
      ],
      structuredContent: { ...view.result, report: record.report },
      ...(isError ? { isError: true } : {}),
    },
  };
}

// The year to report on, as both start tools take it.
const yearInput = z
  .number({ error: "year must be a whole number, e.g. 2025." })
  .int("year must be a whole number, e.g. 2025.")
  .min(FIRST_YEAR, `year can't be before ${FIRST_YEAR}.`)
  .max(2100, "year can't be after 2100.")
  .describe("The calendar year to report on, e.g. 2025.");

// Stops an unfinished report: terminates its Workflow run, then marks the row
// cancelled with the reason. What tasks/cancel and cancel_sales_report share,
// so both follow the same rule. Returns the row's status afterwards (still
// the finished status if the report ended first). Throws on a database error.
async function stopReport(
  inTenant: TenantRunner,
  tenant: TenantContext,
  workflow: Workflow<ReportParams>,
  reportId: string,
  reason: string,
  caller: string,
): Promise<ReportStatus | null> {
  try {
    await span("workflow.terminate", { workflow: REPORT_WORKFLOW }, async () => (await workflow.get(reportId)).terminate());
  } catch (error) {
    // The run may have just ended, or the engine may not know it. The row is
    // still marked cancelled below, and every write the run makes moves only
    // an unfinished row, so a run that carries on can't publish it.
    console.warn(`${caller}: couldn't terminate the run`, { requestId: tenant.requestId, ...safeErrorFields(error) });
  }
  return inTenant((tx) => cancelReport(tx, tenant.orgId, reportId, reason));
}

// Who may cancel a report, and the reason recorded for each.
function cancelReason(record: ReportRecord, tenant: TenantContext): string | null {
  if (record.requestedBy === tenant.userId) return "cancelled by the person who started it";
  return tenant.role === "admin" ? "cancelled by a company admin" : null;
}

export function registerReportTools(
  server: McpServer,
  inTenant: TenantRunner,
  tenant: TenantContext,
  workflow: Workflow<ReportParams>,
  confirm: Confirmer,
  guard: PlanGuard,
): void {
  // Step 20 (BILLING.md): a report spends report-months, 12 for each year it
  // covers, from the company's monthly plan. Before anything starts:
  //  - a report that doesn't fit what's left is refused, with the upgrade hint;
  //  - one that uses LARGE_SHARE (10%) or more of the month's report-months
  //    asks the person first, in a form that states the share (or the
  //    two-call fallback), unless the caller already asked them (askedFor);
  //  - then the units are counted, in the company's own counter, exactly.
  // Returns the plan the report starts on (recorded in the run, which stops
  // if the company later moves to a lower plan) and the units, to refund if
  // no new report was started.
  type Reserved = { ok: true; plan: PlanId; units: number } | { ok: false; result: CallToolResult | InputRequiredResult };
  function shareText(years: number, units: number, used: number, limit: number, plan: PlanId): string {
    const share = Math.round((units / limit) * 100);
    return (
      `A ${years}-year report uses ${units} of your company's ${limit} report-months this month on the ${PLANS[plan].name} plan ` +
      `(${share}%); ${Math.max(0, limit - used - units)} will be left after it.`
    );
  }
  async function reservePlan(
    ctx: ServerContext,
    tool: string,
    args: Record<string, unknown>,
    years: number,
    token: string | undefined,
    askedFor = false,
  ): Promise<Reserved> {
    const units = REPORT_MONTHS_PER_YEAR * years;
    let snap: Awaited<ReturnType<PlanGuard["usage"]["snapshot"]>>;
    try {
      snap = await guard.usage.snapshot();
    } catch (error) {
      console.error(`${tool}: plan check failed`, safeErrorFields(error));
      return { ok: false, result: toolError("This report couldn't be checked against your company's plan right now, so nothing was started. Try again in a moment.", "state") };
    }
    if (!snap.ok) return { ok: false, result: toolError("Your company's usage couldn't be opened for this sign-in. Sign in again, then retry.", "state") };
    const { usage } = snap;
    const limit = usage.limits.report_months;
    const used = usage.used.report_months;
    if (used + units > limit) return { ok: false, result: await planLimitError("report_months", units, usage, guard.hint) };
    if (!askedFor && units >= LARGE_SHARE * limit) {
      const gate = await confirm.gate(
        ctx,
        { tool, args, what: `${shareText(years, units, used, limit, usage.plan)} It runs in the background.`, word: "BUILD", wordLabel: "the word BUILD" },
        token,
      );
      if (!gate.ok) return { ok: false, result: gate.result };
    }
    const taken = await guard.usage.consume("report_months", units);
    if (!taken.ok) {
      if (taken.error === "not_your_company") return { ok: false, result: toolError("Your company's usage couldn't be opened for this sign-in. Sign in again, then retry.", "state") };
      return { ok: false, result: await planLimitError(taken.meter, taken.asked, taken.usage, guard.hint) };
    }
    return { ok: true, plan: taken.usage.plan, units };
  }
  // Gives the units back when no new report started (one already existed, or
  // the start failed). Best effort: a failed refund only over-counts.
  async function refund(tool: string, units: number) {
    await guard.usage.refund("report_months", units).catch((error: unknown) => console.warn(`${tool}: couldn't refund report-months`, safeErrorFields(error)));
  }

  // Starts a report (or finds the one already going for that year) and its
  // Workflow run: what start_sales_report and generate_sales_report share.
  // Returns the tool error to answer with if it couldn't.
  async function startReport(tool: string, year: number, years = 1, confirmed = false, plan?: PlanId) {
    const thisYear = new Date().getUTCFullYear();
    const lastYear = year + years - 1;
    if (lastYear > thisYear) {
      return toolError(
        years > 1
          ? `${lastYear} hasn't started yet, so a ${years}-year report from ${year} can't be built. Choose fewer years, or start earlier.`
          : `${year} hasn't started yet, so there are no sales to report. Choose ${thisYear} or an earlier year.`,
      );
    }
    const envelope = tenantEnvelope(tenant);
    const started = await withDatabase(tool, "No report was started. Try again in a minute.", () =>
      inTenant((tx) => startOrFindReport(tx, envelope, year, crypto.randomUUID(), years)),
    );
    if ("isError" in started) return started;

    if (!started.existing) {
      try {
        // The run's id is the report's id, so get_report_status finds both.
        // The params are the tenant envelope from the verified token.
        const params: ReportParams = { envelope, reportId: started.reportId, year, years, confirmed, ...(plan ? { plan } : {}) };
        await span("workflow.create", { workflow: REPORT_WORKFLOW, tool }, () => workflow.create({ id: started.reportId, params }));
      } catch (error) {
        console.error(`${tool}: couldn't start the run`, { requestId: tenant.requestId, ...safeErrorFields(error) });
        await inTenant((tx) => endReport(tx, tenant.orgId, started.reportId, "failed", "the background run couldn't be started")).catch(() => {});
        return toolError("The report couldn't be started in the background, so nothing was built. Try again in a minute.", "workflow");
      }
    }
    return started;
  }

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start building the company's sales report for one calendar year (1 January to 31 December): total revenue, " +
        "orders and units, every month, and the top 10 products and customers. It runs in the background and answers " +
        "at once with a report_id; then call get_report_status with that id until it has finished (a few seconds to a " +
        "minute). For the year still running, the report is scheduled and built after 31 December. If a report for " +
        "that year is already being built or waiting for approval in this company, you get that one instead of a new " +
        "one. A finished report waits for a company admin's approval before it's published. Any member of the company " +
        "can start one. It uses 12 of the company's monthly report-months; if that's a large share of the plan, the " +
        "user is asked to confirm first (a form, or a confirmation_token to send back once they said yes). " +
        "Use this for ONE year; for several years in one report, use generate_sales_report. " +
        "For quick totals right now, use get_sales_summary instead.",
      inputSchema: z.strictObject({ year: yearInput, confirmation_token: confirmationTokenInput }),
      outputSchema: startedSchema,
      annotations: {
        title: "Start a year-end sales report",
        readOnlyHint: false,
        // It only adds a report; nothing existing is changed or removed.
        destructiveHint: false,
        // Not idempotent: once a report is published, refused or failed, the
        // same call starts a new one.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ year, confirmation_token }, ctx) => {
      // Step 20: the plan's report-months first (and the person's yes for a
      // large share of them).
      const reserved = await reservePlan(ctx, "start_sales_report", { year }, 1, confirmation_token);
      if (!reserved.ok) return reserved.result;
      const started = await startReport("start_sales_report", year, 1, false, reserved.plan);
      if ("isError" in started || started.existing) await refund("start_sales_report", reserved.units);
      if ("isError" in started) return started;
      const thisYear = new Date().getUTCFullYear();

      const result = { report_id: started.reportId, year, status: started.status, existing: started.existing };
      const text = started.existing
        ? `A ${year} report is already ${started.status.replaceAll("_", " ")} in this company: report ${started.reportId}. ` +
          "Call get_report_status with this report_id to see it."
        : `Report ${started.reportId} for ${year} started in the background` +
          (year === thisYear ? `; as ${year} is still running, it will be built after 31 December. ` : ". ") +
          "Call get_report_status with this report_id to see progress and, once saved, the summary.";
      return { content: [{ type: "text" as const, text }], structuredContent: result };
    },
  );

  // get_report_status has a screen (MCP Apps, step 14 prompt 5): the
  // TaskStatus widget shows the report's progress, keeps asking this same tool
  // (through the host) while it builds, then shows the finished report. The
  // result is unchanged, text included, for hosts without widgets.
  registerAppTool(
    server,
    "get_report_status",
    {
      title: "Check a sales report (progress screen)",
      _meta: { ui: { resourceUri: WIDGETS.taskStatus.uri } },
      description:
        "Show where a year-end sales report started with start_sales_report or generate_sales_report has got to: " +
        "its status (building, waiting_for_year_end, awaiting_confirmation, awaiting_approval, published, refused, " +
        "expired, failed or cancelled), the step it's on, any " +
        "error, and, once saved, a short summary: revenue, orders, units, the best month and the top 3 products and " +
        "customers. In apps that show screens, the result appears as a progress screen that follows the report " +
        "by itself until it's saved, then shows the finished report: totals, every month and the top products and " +
        "customers. Use this when the user asks how a report is going or wants to see it: 'how is the 2025 report " +
        "coming along?', 'show me the sales report you started', 'is the report ready?'. Without a screen, if it's " +
        "still building, wait a few seconds and call it again. You see every report of your own company, whoever " +
        "started it, and none of any other company. To start a report use start_sales_report or " +
        "generate_sales_report; to approve one, approve_report; to cancel one, cancel_sales_report; for quick totals right now, get_sales_summary.",
      inputSchema: z.strictObject({
        report_id: z
          .uuid({ error: "report_id must be the id start_sales_report returned, e.g. 3f2b8c1e-...." })
          .max(36, "report_id must be the id start_sales_report returned, e.g. 3f2b8c1e-....")
          .describe("The report_id that start_sales_report returned."),
      }),
      outputSchema: statusSchema,
      annotations: { title: "Check a sales report", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ report_id }) => {
      // The row first, through row-level security: only this company's report
      // is found, so another company's run is never looked up.
      const record = await withDatabase("get_report_status", "Try again in a minute.", () =>
        inTenant((tx) => findReport(tx, tenant.orgId, report_id)),
      );
      if (record === null) {
        return toolError(`No report ${report_id} in this company. Check the id that start_sales_report returned.`, "not_found");
      }
      if ("isError" in record) return record;

      const { result, text } = reportView(record, await runStatusOf(workflow, report_id), tenant.userId);
      return { content: [{ type: "text" as const, text }], structuredContent: result };
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report for publishing",
      description:
        "Approve a year-end sales report that is awaiting_approval (see get_report_status), so it's published. Only " +
        "company admins can approve. It sends the approval to the report's background run and answers at once; the " +
        "run then checks again that you are still an admin (and that whoever started it is still a member) and " +
        "publishes it, or refuses it if either lost the right. Call get_report_status a few seconds later to see it " +
        "published. Approving a report that is already published changes nothing. Only approve a report the user has " +
        "asked you to approve.",
      inputSchema: z.strictObject({
        report_id: z
          .uuid({ error: "report_id must be the id start_sales_report returned, e.g. 3f2b8c1e-...." })
          .max(36, "report_id must be the id start_sales_report returned, e.g. 3f2b8c1e-....")
          .describe("The report_id of the report to approve."),
      }),
      outputSchema: z.object({
        report_id: z.string(),
        status: z.enum(REPORT_STATUSES),
        approval_sent: z.boolean(),
      }),
      annotations: {
        title: "Approve a sales report for publishing",
        readOnlyHint: false,
        // Publishing adds a status and an approver; nothing is removed.
        destructiveHint: false,
        // Approving twice publishes once: the run takes one approval, and the
        // publish only moves a report still awaiting approval.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ report_id }) => {
      // The role read on THIS request. The run checks it again right before
      // publishing, because it may change between now and then.
      if (tenant.role !== "admin") return forbidden("approve reports");

      // The row first, through row-level security: another company's report
      // is "not found", and its run is never sent anything.
      const record = await withDatabase("approve_report", "Nothing was approved. Try again in a minute.", () =>
        inTenant((tx) => findReport(tx, tenant.orgId, report_id)),
      );
      if (record === null) {
        return toolError(`No report ${report_id} in this company. Check the id that start_sales_report returned.`, "not_found");
      }
      if ("isError" in record) return record;

      const result = (approvalSent: boolean) => ({ report_id, status: record.status, approval_sent: approvalSent });
      if (record.status === "published") {
        return { content: [{ type: "text" as const, text: `Report ${report_id} is already published. Nothing more to do.` }], structuredContent: result(false) };
      }
      if (record.status !== "awaiting_approval") {
        return toolError(
          `Report ${report_id} is ${record.status.replaceAll("_", " ")}, not awaiting approval, so it can't be approved. ` +
            nextStep(record, "unknown"),
        );
      }

      try {
        const payload: ApprovalPayload = { approverId: tenant.userId, requestId: tenant.requestId };
        await span("workflow.sendEvent", { workflow: REPORT_WORKFLOW, event: APPROVAL_EVENT }, async () =>
          (await workflow.get(report_id)).sendEvent({ type: APPROVAL_EVENT, payload }),
        );
      } catch (error) {
        console.error("approve_report: couldn't send the approval", { requestId: tenant.requestId, ...safeErrorFields(error) });
        return toolError("The approval couldn't be sent to the report's run, so nothing was approved. Try again in a minute.", "workflow");
      }
      const text =
        `Approval sent for report ${report_id} (${record.year}). The run now checks you're still an admin and publishes it. ` +
        "Call get_report_status in a few seconds to see it published.";
      return { content: [{ type: "text" as const, text }], structuredContent: result(true) };
    },
  );

  // cancel_sales_report: tasks/cancel for clients without MCP Tasks (Claude
  // and ChatGPT today). The same rule: the person who started the report, or
  // a company admin, while it's unfinished.
  server.registerTool(
    "cancel_sales_report",
    {
      title: "Cancel a sales report",
      description:
        "Cancel a year-end sales report that hasn't finished: one that is building, waiting for the year to end, " +
        "waiting for its size to be confirmed, or waiting for approval (see get_report_status). It stops the report's " +
        "background run and marks the report cancelled; this can't be undone, and to have the report after all you " +
        "start a new one with start_sales_report or generate_sales_report. Only the person who started the report or " +
        "a company admin can cancel it. A published report can't be cancelled, and one that already ended (refused, " +
        "expired, failed or cancelled) is left as it is. Use this when the user asks to cancel or stop a report, e.g. " +
        "'cancel the 2024 report' or 'stop that report, I started the wrong year'. It asks the user to confirm first " +
        "(they type the report's first year); a client without forms gets a confirmation_token instead. To check a " +
        "report instead, use get_report_status.",
      inputSchema: z.strictObject({
        report_id: z
          .uuid({ error: "report_id must be the id start_sales_report returned, e.g. 3f2b8c1e-...." })
          .max(36, "report_id must be the id start_sales_report returned, e.g. 3f2b8c1e-....")
          .describe("The report_id of the report to cancel."),
        confirmation_token: confirmationTokenInput,
      }),
      outputSchema: z.object({
        report_id: z.string(),
        status: z.enum(REPORT_STATUSES),
        cancelled: z.boolean(),
      }),
      annotations: {
        title: "Cancel a sales report",
        readOnlyHint: false,
        // The run is stopped and its work is lost: it can't be resumed.
        destructiveHint: true,
        // Cancelling twice: the second call finds it cancelled and changes nothing.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ report_id, confirmation_token }, ctx) => {
      // The row first, through row-level security: another company's report
      // is "not found", and its run is never touched.
      const record = await withDatabase("cancel_sales_report", "Nothing was cancelled. Try again in a minute.", () =>
        inTenant((tx) => findReport(tx, tenant.orgId, report_id)),
      );
      if (record === null) {
        return toolError(`No report ${report_id} in this company. Check the id that start_sales_report returned.`, "not_found");
      }
      if ("isError" in record) return record;

      const reason = cancelReason(record, tenant);
      if (reason === null) {
        return toolError(
          "Forbidden (403): only the person who started this report or a company admin can cancel it, and you're " +
            "neither. Ask them to cancel it. Retrying won't help.",
        );
      }
      const result = (status: ReportStatus, cancelled: boolean) => ({ report_id, status, cancelled });
      if (!UNFINISHED.includes(record.status)) {
        const text =
          record.status === "published"
            ? `Report ${report_id} is already published, so it can't be cancelled. Nothing changed.`
            : `Report ${report_id} already ended (${record.status.replaceAll("_", " ")}). Nothing changed.`;
        return { content: [{ type: "text" as const, text }], structuredContent: result(record.status, false) };
      }

      // Every check above has passed (and runs again on the confirmed call):
      // now the person confirms, by typing the report's first year.
      const gate = await confirm.gate(
        ctx,
        {
          tool: "cancel_sales_report",
          args: { report_id },
          what:
            `Cancel the ${yearsLabel(record.year, record.years)} sales report (report ${report_id}, now ` +
            `${record.status.replaceAll("_", " ")}). Its background run is stopped and its work is lost; it can't be ` +
            "resumed, only started again.",
          word: String(record.year),
          wordLabel: "the report's first year",
        },
        confirmation_token,
      );
      if (!gate.ok) return gate.result;

      const status = await withDatabase("cancel_sales_report", "The report may not be cancelled. Check it with get_report_status.", () =>
        stopReport(inTenant, tenant, workflow, report_id, reason, "cancel_sales_report"),
      );
      if (status !== null && typeof status === "object") return status;
      const now = status ?? record.status;
      const cancelled = now === "cancelled";
      const text = cancelled
        ? `Report ${report_id} (${yearsLabel(record.year, record.years)}) is cancelled: its background run was stopped. To have it after all, start it again.`
        : `Report ${report_id} finished (${now.replaceAll("_", " ")}) before it could be cancelled. Nothing changed.`;
      return { content: [{ type: "text" as const, text }], structuredContent: result(now, cancelled) };
    },
  );

  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a year-end sales report (as a task)",
      description:
        "Build the company's sales report for one calendar year (1 January to 31 December), or for up to 3 years in " +
        "a row with `years`: total revenue, orders and units, every month, and the top 10 products and customers. It " +
        "is long-running work: a client that supports MCP Tasks gets a task back at once and follows it with " +
        "tasks/get until the report is published; any other client gets a report_id and checks it with " +
        "get_report_status. A report of more than one year asks the user to confirm its size first: as a task, " +
        "through a form; otherwise the first call only states the size, starts nothing and gives you a " +
        "confirmation_token, and you call again with it once the user has said yes. For the year still running, the report is built after 31 " +
        "December. If the same report is already being built or waiting in this company, you get that one instead " +
        "of a new one. A finished report waits for a company admin's approval (approve_report) before it's " +
        "published. Any member of the company can start one. For one year, start_sales_report does the same; use " +
        "this tool when the user wants several years in one report, or when your client supports MCP Tasks. For " +
        "quick totals right now, use get_sales_summary.",
      inputSchema: z.strictObject({
        year: yearInput.describe("The first calendar year to report on, e.g. 2025."),
        years: z
          .number({ error: `years must be a whole number from 1 to ${MAX_YEARS}.` })
          .int(`years must be a whole number from 1 to ${MAX_YEARS}.`)
          .min(1, "years must be at least 1.")
          .max(MAX_YEARS, `years can't be more than ${MAX_YEARS}.`)
          .default(1)
          .describe(`How many calendar years, from year on (1 to ${MAX_YEARS}; default 1). More than 1 needs the user's confirmation.`),
        confirmation_token: confirmationTokenInput,
      }),
      // No outputSchema, on purpose: to a client with Tasks this tool answers
      // with a task handle, which has no structuredContent, and the SDK
      // refuses any non-error result without one when an outputSchema is set.
      // The structured answers still follow startedSchema (here) and
      // statusSchema (in the completed task's result).
      annotations: {
        title: "Generate a year-end sales report (as a task)",
        readOnlyHint: false,
        // It only adds a report; nothing existing is changed or removed.
        destructiveHint: false,
        // Like start_sales_report: once a report has ended, the same call
        // starts a new one.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ year, years, confirmation_token }, ctx) => {
      const tasks = declaredTasks(ctx);
      // A report of more than one year needs the user's yes. A client with
      // Tasks AND form elicitation gets it through the task (input_required);
      // any other client through src/confirm.ts: a form on this call if it can
      // show one, else the two-call fallback with a sealed confirmation_token.
      let confirmed = false;
      // Step 20: what the report costs from the month's report-months, said
      // in the same confirmation as its size when there is one.
      const snap = await guard.usage.snapshot().catch(() => null);
      const planNote =
        snap?.ok === true
          ? ` ${shareText(years, REPORT_MONTHS_PER_YEAR * years, snap.usage.used.report_months, snap.usage.limits.report_months, snap.usage.plan)}`
          : "";
      if (years > 1 && !(tasks && declaredFormElicitation(ctx))) {
        const lastYear = year + years - 1;
        const thisYear = new Date().getUTCFullYear();
        if (lastYear > thisYear) {
          return toolError(`${lastYear} hasn't started yet, so a ${years}-year report from ${year} can't be built. Choose fewer years, or start earlier.`);
        }
        const orders = await withDatabase("generate_sales_report", "Nothing was started. Try again in a minute.", () =>
          inTenant((tx) => countOrders(tx, tenant.orgId, year, years)),
        );
        if (typeof orders !== "number") return orders;
        const gate = await confirm.gate(
          ctx,
          {
            tool: "generate_sales_report",
            args: { year, years },
            what:
              `Build a ${years}-year sales report (${yearsLabel(year, years)}): it reads ${orders} orders in the ` +
              `background before an admin approves it.${planNote}`,
            word: "BUILD",
            wordLabel: "the word BUILD",
          },
          confirmation_token,
        );
        if (!gate.ok) return gate.result;
        confirmed = true;
      }

      // The plan's report-months. Already asked above when the size was
      // confirmed here; otherwise asked now if it's a large share.
      const reserved = await reservePlan(ctx, "generate_sales_report", { year, years }, years, confirmation_token, confirmed);
      if (!reserved.ok) return reserved.result;
      const started = await startReport("generate_sales_report", year, years, confirmed, reserved.plan);
      if ("isError" in started || started.existing) await refund("generate_sales_report", reserved.units);
      if ("isError" in started) return started;

      if (tasks) {
        // The row and the run already exist (the spec wants the task durable
        // before its handle is sent), so the handle can be read back from the
        // row: one more query, through row-level security.
        const record = await withDatabase("generate_sales_report", "Check it with get_report_status.", () =>
          inTenant((tx) => findReport(tx, tenant.orgId, started.reportId)),
        );
        if (record === null) return toolError("The report was started but couldn't be read back. Check it with get_report_status.");
        if ("isError" in record) return record;
        const task = taskFor(record, "unknown", tenant.userId);
        const handle = createTaskResultSchema.parse({
          resultType: "task",
          taskId: task.taskId,
          // A brand-new report is always still working; one already going for
          // that year may be waiting for approval, which is "working" too.
          status: "working",
          statusMessage: task.statusMessage,
          createdAt: task.createdAt,
          lastUpdatedAt: task.lastUpdatedAt,
          ttlMs: task.ttlMs,
          pollIntervalMs: task.pollIntervalMs,
        });
        // The SDK passes resultType "task" through on tools/call; its types
        // only know CallToolResult, hence the cast.
        return handle as unknown as CallToolResult;
      }

      // No Tasks: the step 13 way, an ordinary result and a hint.
      const result = startedSchema.parse({ report_id: started.reportId, year, status: started.status, existing: started.existing });
      const label = yearsLabel(year, years);
      const text =
        (started.existing
          ? `A ${label} report is already ${started.status.replaceAll("_", " ")} in this company: report ${started.reportId}. `
          : `Report ${started.reportId} for ${label} started in the background. `) +
        "Call get_report_status with this report_id to see progress and, once saved, the summary.";
      return { content: [{ type: "text" as const, text }], structuredContent: result };
    },
  );
}

// tasks/get (Tasks extension, 2026-07-28). It arrives on /mcp like every other
// request, so index.ts has already checked the token and resolved the tenant,
// and this server was built for that tenant. The row is read inside the
// tenant's transaction: another company's report is invisible under
// row-level security, so it gets the same -32602 as an id that doesn't exist,
// and the caller can't tell the two apart.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerReportTasks(
  server: McpServer,
  inTenant: TenantRunner,
  tenant: TenantContext,
  workflow: Workflow<ReportParams>,
): void {
  // Listed in server/discover: capabilities.extensions["io.modelcontextprotocol/tasks"] = {}.
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  server.server.setRequestHandler(
    "tasks/get",
    { params: z.object({ taskId: z.string().max(200) }), result: getTaskResultSchema },
    async ({ taskId }, ctx) => {
      // A client that didn't declare Tasks on this request: -32021 (spec).
      requireTasks(ctx, "tasks/get");
      const record = await findTask("tasks/get", taskId);
      // Only now, for this company's own report, is its run asked.
      return getTaskResultSchema.parse(taskFor(record, await runStatusOf(workflow, taskId), tenant.userId));
    },
  );

  // tasks/update: the answer to the size confirmation (the input_required
  // form). Only the person who started the report may answer it. Their
  // membership was re-read in the database for THIS request (resolveTenant in
  // index.ts refuses a removed user before any handler runs), and the run
  // checks it once more when the answer arrives, in case they are removed in
  // between. An answer to a question that isn't outstanding is ignored (spec).
  server.server.setRequestHandler(
    "tasks/update",
    // inputResponses isn't in params here: the SDK lifts it off the wire into
    // ctx.mcpReq.inputResponses, the same as for a retried tools/call.
    { params: z.object({ taskId: z.string().max(200) }), result: emptyResultSchema },
    async ({ taskId }, ctx) => {
      requireTasks(ctx, "tasks/update");
      const inputResponses = ctx.mcpReq.inputResponses ?? {};
      const record = await findTask("tasks/update", taskId);
      if (record.requestedBy !== tenant.userId) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to update task: only the person who started this report can answer its question.");
      }
      const response = inputResponses[CONFIRM_KEY];
      if (record.status !== "awaiting_confirmation" || response === undefined) return {};

      // Yes only for an accepted form that says yes. Declined, dismissed
      // (cancel) or "no" all mean: don't build it, and the run cancels it.
      const answer = elicitResultSchema.safeParse(response);
      // "yes" from the form; true too, from a client that sends the choice as a boolean.
      const choice = answer.success ? answer.data.content?.confirm : undefined;
      const confirmed = answer.success && answer.data.action === "accept" && (choice === "yes" || choice === true);
      // The shape of the answer, never its other content: enough to see why a
      // client's "yes" was read as "no".
      console.log("tasks/update: answer", {
        requestId: tenant.requestId,
        valid: answer.success,
        action: answer.success ? answer.data.action : null,
        confirm: typeof choice === "string" || typeof choice === "boolean" ? choice : typeof choice,
        confirmed,
      });
      try {
        const payload: ConfirmationPayload = { userId: tenant.userId, requestId: tenant.requestId, confirmed };
        await span("workflow.sendEvent", { workflow: REPORT_WORKFLOW, event: CONFIRMATION_EVENT }, async () =>
          (await workflow.get(taskId)).sendEvent({ type: CONFIRMATION_EVENT, payload }),
        );
      } catch (error) {
        console.error("tasks/update: couldn't send the answer", { requestId: tenant.requestId, ...safeErrorFields(error) });
        throw new ProtocolError(ProtocolErrorCode.InternalError, "Failed to update task: the answer couldn't reach the report's run. Try again in a minute.");
      }
      return {};
    },
  );

  // tasks/cancel: the person who started the report, or a company admin,
  // may cancel it while it's unfinished. It terminates the Workflow run and
  // marks the row cancelled. Cancelling a finished report changes nothing
  // (cancellation is cooperative in the spec), and the answer is an empty ack.
  server.server.setRequestHandler(
    "tasks/cancel",
    { params: z.object({ taskId: z.string().max(200) }), result: emptyResultSchema },
    async ({ taskId }, ctx) => {
      requireTasks(ctx, "tasks/cancel");
      const record = await findTask("tasks/cancel", taskId);
      const reason = cancelReason(record, tenant);
      if (reason === null) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to cancel task: only the person who started this report or a company admin can cancel it.");
      }
      if (!UNFINISHED.includes(record.status)) return {};
      try {
        await stopReport(inTenant, tenant, workflow, taskId, reason, "tasks/cancel");
      } catch (error) {
        console.error("tasks/cancel: database error", { requestId: tenant.requestId, ...safeErrorFields(error) });
        throw new ProtocolError(ProtocolErrorCode.InternalError, "Failed to cancel task: the database is unavailable. Try again in a minute.");
      }
      return {};
    },
  );

  // Every task method needs the extension declared on its own request: -32021.
  function requireTasks(ctx: ServerContext, method: string): void {
    if (!declaredTasks(ctx)) {
      throw new MissingRequiredClientCapabilityError(
        { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } },
        `${method} needs the io.modelcontextprotocol/tasks extension declared in this request's _meta`,
      );
    }
  }

  // The caller's own company's report with this id, or the same -32602 for
  // an id that isn't a uuid, doesn't exist, or belongs to another company
  // (invisible under row-level security): the caller can't tell them apart.
  async function findTask(method: string, taskId: string): Promise<ReportRecord> {
    const notFound = `Failed to ${method === "tasks/get" ? "retrieve" : method === "tasks/update" ? "update" : "cancel"} task: Task not found`;
    // Not a uuid can't be one of ours: no need to ask the database.
    if (!UUID.test(taskId)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, notFound);
    let record: ReportRecord | null;
    try {
      record = await inTenant((tx) => findReport(tx, tenant.orgId, taskId));
    } catch (error) {
      console.error(`${method}: database error`, { requestId: tenant.requestId, ...safeErrorFields(error) });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The database is unavailable. Try again in a minute.");
    }
    if (record === null) throw new ProtocolError(ProtocolErrorCode.InvalidParams, notFound);
    return record;
  }
}

// tasks/update and tasks/cancel answer with an empty acknowledgement.
const emptyResultSchema = z.object({});
// The client's answer to the form: an ElicitResult.
const elicitResultSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.unknown()).optional(),
});
// A report a cancel can still stop.
const UNFINISHED: ReportStatus[] = ["building", "waiting_for_year_end", "awaiting_confirmation", "awaiting_approval"];
