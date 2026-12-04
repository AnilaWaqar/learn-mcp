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
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forbidden } from "./company-tools";
import { safeErrorFields, toolError, withDatabase } from "./errors";
import {
  APPROVAL_EVENT,
  type ApprovalPayload,
  endReport,
  findReport,
  FIRST_YEAR,
  REPORT_STATUSES,
  startOrFindReport,
  type ReportParams,
  type ReportRecord,
  type ReportStatus,
  type SalesReport,
} from "./reports";
import { tenantEnvelope, type TenantContext } from "./tenant";
import type { TenantRunner } from "./tenant-db";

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
});
type ReportSummary = z.infer<typeof summarySchema>;

const statusSchema = z.object({
  report_id: z.string(),
  year: z.number(),
  status: z.enum(REPORT_STATUSES),
  current_step: z.string(),
  run_status: z.enum(RUN_STATUSES),
  finished: z.boolean(),
  started_by_you: z.boolean(),
  error: z.string().nullable(),
  summary: summarySchema.nullable(),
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
    best_month: best ? { month: MONTHS[best.month - 1] ?? String(best.month), revenue: best.revenue } : null,
    // The top 3 of each list; the saved report keeps the top 10.
    top_products: report.topProducts.slice(0, 3),
    top_customers: report.topCustomers.slice(0, 3).map((c) => ({ name: c.name, orders: c.orders, revenue: c.revenue })),
  };
}

// The engine's view of the run. A run the engine can't find (too old, or never
// started) isn't an error for the tool: the row still says what happened.
async function runStatusOf(workflow: Workflow<ReportParams>, reportId: string): Promise<RunStatus> {
  try {
    const status = (await (await workflow.get(reportId)).status()).status;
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

export function registerReportTools(
  server: McpServer,
  inTenant: TenantRunner,
  tenant: TenantContext,
  workflow: Workflow<ReportParams>,
): void {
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
        "can start one. For quick totals right now, use get_sales_summary instead.",
      inputSchema: z.strictObject({
        year: z
          .number({ error: "year must be a whole number, e.g. 2025." })
          .int("year must be a whole number, e.g. 2025.")
          .min(FIRST_YEAR, `year can't be before ${FIRST_YEAR}.`)
          .max(2100, "year can't be after 2100.")
          .describe("The calendar year to report on, e.g. 2025."),
      }),
      outputSchema: z.object({
        report_id: z.string(),
        year: z.number(),
        status: z.enum(REPORT_STATUSES),
        existing: z.boolean(),
      }),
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
    async ({ year }) => {
      const thisYear = new Date().getUTCFullYear();
      if (year > thisYear) {
        return toolError(`${year} hasn't started yet, so there are no sales to report. Choose ${thisYear} or an earlier year.`);
      }
      const envelope = tenantEnvelope(tenant);
      const started = await withDatabase("start_sales_report", "No report was started. Try again in a minute.", () =>
        inTenant((tx) => startOrFindReport(tx, envelope, year, crypto.randomUUID())),
      );
      if ("isError" in started) return started;

      if (!started.existing) {
        try {
          // The run's id is the report's id, so get_report_status finds both.
          // The params are the tenant envelope from the verified token.
          const params: ReportParams = { envelope, reportId: started.reportId, year };
          await workflow.create({ id: started.reportId, params });
        } catch (error) {
          console.error("start_sales_report: couldn't start the run", { requestId: tenant.requestId, ...safeErrorFields(error) });
          await inTenant((tx) => endReport(tx, tenant.orgId, started.reportId, "failed", "the background run couldn't be started")).catch(() => {});
          return toolError("The report couldn't be started in the background, so nothing was built. Try again in a minute.");
        }
      }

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

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Show where a year-end sales report started with start_sales_report has got to: its status (building, " +
        "waiting_for_year_end, awaiting_approval, published, refused, expired or failed), the step it's on, any " +
        "error, and, once saved, a short summary: revenue, orders, units, the best month and the top 3 products and " +
        "customers. If it's still building, wait a few seconds and call it again. You see every report of your own " +
        "company, whoever started it, and none of any other company.",
      inputSchema: z.strictObject({
        report_id: z
          .uuid({ error: "report_id must be the id start_sales_report returned, e.g. 3f2b8c1e-...." })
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
        return toolError(`No report ${report_id} in this company. Check the id that start_sales_report returned.`);
      }
      if ("isError" in record) return record;

      const runStatus = await runStatusOf(workflow, report_id);
      const stopped = record.status === "building" && (runStatus === "errored" || runStatus === "terminated");
      const summary = record.report ? summarize(record.report) : null;
      // The error is always our own words (the row's reason), never the
      // engine's raw error, which could carry database details.
      const error = stopped
        ? "the run stopped before it could save the report"
        : record.status === "refused" || record.status === "failed" || record.status === "expired"
          ? record.refusedReason
          : null;
      const result = {
        report_id,
        year: record.year,
        status: record.status,
        current_step: record.currentStep,
        run_status: runStatus,
        finished: record.status !== "building" && record.status !== "waiting_for_year_end",
        started_by_you: record.requestedBy === tenant.userId,
        error,
        summary,
      };

      const lines = [`Report ${report_id} (${record.year}): ${record.status.replaceAll("_", " ")}. Current step: ${record.currentStep}.`];
      if (summary) {
        lines.push(
          `Revenue ${money(summary.revenue, summary.currency)} from ${summary.orders} orders (${summary.units} units).` +
            (summary.best_month ? ` Best month: ${summary.best_month.month} (${money(summary.best_month.revenue, summary.currency)}).` : ""),
        );
        if (summary.top_products.length > 0) lines.push(`Top products: ${summary.top_products.map((p) => `${p.name} (${money(p.revenue, summary.currency)})`).join(", ")}.`);
        if (summary.top_customers.length > 0) lines.push(`Top customers: ${summary.top_customers.map((c) => `${c.name} (${money(c.revenue, summary.currency)})`).join(", ")}.`);
      }
      lines.push(nextStep(record, runStatus));
      return { content: [{ type: "text" as const, text: lines.join("\n") }], structuredContent: result };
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
        return toolError(`No report ${report_id} in this company. Check the id that start_sales_report returned.`);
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
        await (await workflow.get(report_id)).sendEvent({ type: APPROVAL_EVENT, payload });
      } catch (error) {
        console.error("approve_report: couldn't send the approval", { requestId: tenant.requestId, ...safeErrorFields(error) });
        return toolError("The approval couldn't be sent to the report's run, so nothing was approved. Try again in a minute.");
      }
      const text =
        `Approval sent for report ${report_id} (${record.year}). The run now checks you're still an admin and publishes it. ` +
        "Call get_report_status in a few seconds to see it published.";
      return { content: [{ type: "text" as const, text }], structuredContent: result(true) };
    },
  );
}
