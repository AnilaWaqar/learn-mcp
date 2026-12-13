// The generate_sales_report Workflow (step 13): a durable job that builds one
// company's year-end sales report. It runs in this same Worker, beside /mcp,
// and the tools start it and check on it (prompt 4).
//
// Why a Workflow and not one tool call: a year of orders is read in many
// pages, the report may have to wait for the year to end, and (prompt 5) it
// waits days for an admin's approval. A tool call can't run that long, and a
// Worker keeps nothing in memory between requests. A Workflow saves each
// finished step's result, so after a crash, a retry or a redeploy it carries
// on from the next step instead of starting again.
//
// The steps, in order (each name is fixed, so a replay finds its saved result):
//   1. "check the request"           Zod-checks the params, re-checks the starter is still a member
//   1a. "count orders"               (step 14) counts what it will read; a report of more than one
//                                    year then waits in awaiting_confirmation:
//      "wait for confirmation"        step.waitForEvent, up to 7 days, for tasks/update's answer
//      "check the confirmation"       same user, still a member, said yes: or it ends as cancelled
//   2. "mark waiting for year end"   only for the year still running, then
//      "wait for the year to end"     step.sleepUntil 1 January (no CPU used while it sleeps)
//   3. "read orders page N"          100 orders per step, summed in SQL
//   4. "compute totals"              merges the pages in plain TypeScript
//   5. "save report"                 re-checks the starter, saves the totals to sales_reports
//   6. "wait for approval"           step.waitForEvent, up to 7 days, for approve_report's event
//      ("mark expired" if none comes)
//   7. "publish"                     re-checks the approver is still an admin and the starter a
//                                    member, then publishes, or ends the run as refused
// Every step is safe to run twice; the comment on each says why.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { safeErrorFields } from "./errors";
import { findCompanyTier, findMembership, type Membership } from "./membership";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  ApprovalPayload,
  cancelReport,
  closeAwaiting,
  companyCurrency,
  CONFIRMATION_EVENT,
  CONFIRMATION_TIMEOUT,
  ConfirmationPayload,
  countOrders,
  endReport,
  findReport,
  markStep,
  MAX_PAGES,
  mergePages,
  publishReport,
  ORDERS_PER_PAGE,
  readOrdersPage,
  recordPlan,
  ReportParams,
  saveReport,
  yearEndWait,
  type PageCursor,
  type PageTotals,
  type ReportStatus,
} from "./reports";
import { RESOURCES } from "./resource-names";
import { planNoLongerAllows } from "./plan-meter";
import { tenantDatabase, type TenantRunner } from "./tenant-db";

// The binding's name in wrangler.jsonc, and the Workflow's name in the
// Cloudflare dashboard (Workers & Pages > Workflows).
export const REPORT_WORKFLOW = RESOURCES.reportWorkflow;

// Steps that talk to Neon or D1: a failure (Neon waking up, a network blip) is
// tried again 3 times, 10 s, 20 s and 40 s apart, and each try gets a minute.
// Bad data or a lost right is never retried: those throw NonRetryableError or
// end the run on purpose.
const DATABASE_STEP: WorkflowStepConfig = {
  retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
};

// Where the company's data lives, worked out in step 1 and saved with its
// result, so later steps use the same database.
type Place = Pick<Membership, "tier" | "databaseBinding">;

type Check =
  | { ok: true; place: Place; currency: string; waitUntil: string | null }
  | { ok: false; status: "refused" | "not_found"; reason: string };

// What the run returns; get_report_status (prompt 4) shows it.
export interface ReportOutput {
  reportId: string;
  status: ReportStatus | "not_found";
}

// The reason a report ends as cancelled when its starter was removed while it
// waited for their confirmation (step 14, authority at run time).
export const REMOVED_WHILE_WAITING = "the person who started it is no longer a member of the company, so their confirmation can't be acted on";

export class GenerateSalesReport extends WorkflowEntrypoint<Env, ReportParams> {
  override async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutput> {
    // The params are checked before any step. Bad params can't be fixed by
    // retrying, so the run fails at once with a clear reason.
    const parsed = ReportParams.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("The report's params aren't valid; start the report again from the tool.");
    const { envelope, reportId, year, years, confirmed, plan: startedOn } = parsed.data;
    const lastYear = year + years - 1;
    const orgId = envelope.orgId; // from the verified token, carried in the envelope
    const runner = (place: Place): TenantRunner => tenantDatabase(this.env, { orgId, ...place });
    const log = { requestId: envelope.requestId, reportId, instanceId: event.instanceId };

    // Where the run can mark the row failed if a step runs out of retries.
    let place: Place | null = null;

    try {
      // 1. Is this a real report of this company, started by this person, and
      //    are they still a member? Only reads, plus a status write that only
      //    moves a run still in progress, so it's safe to run twice. The time
      //    is read HERE, inside a step, so a replay sees the saved value.
      const check = await step.do("check the request", DATABASE_STEP, async (): Promise<Check> => {
        const membership = await findMembership(this.env.AUTH_DB, envelope.userId, orgId);
        // A removed member has no membership to read the tier from, but the
        // run must still be refused in the right database.
        const where = membership ?? (await findCompanyTier(this.env.AUTH_DB, orgId));
        const run = runner(where);
        // Row-level security shows only this company's row; another company's
        // report id is simply not found, and nothing is written.
        const record = await run((tx) => findReport(tx, orgId, reportId));
        if (!record || record.requestedBy !== envelope.userId || record.year !== year || record.years !== years) {
          return { ok: false, status: "not_found", reason: "No such report for this company and user." };
        }
        if (!membership) {
          const reason = "the person who started it is no longer a member of the company";
          await run((tx) => endReport(tx, orgId, reportId, "refused", reason));
          return { ok: false, status: "refused", reason };
        }
        // Step 20: the plan at run time (a cancellation since it was queued).
        const planGone = await planNoLongerAllows(this.env, orgId, startedOn);
        if (planGone) {
          await run((tx) => endReport(tx, orgId, reportId, "refused", planGone));
          return { ok: false, status: "refused", reason: planGone };
        }
        const now = new Date();
        if (lastYear > now.getUTCFullYear()) {
          const reason = `${lastYear} hasn't started yet, so there are no sales to report`;
          await run((tx) => endReport(tx, orgId, reportId, "refused", reason));
          return { ok: false, status: "refused", reason };
        }
        const currency = await run(async (tx) => {
          await markStep(tx, orgId, reportId, "checked the request");
          return companyCurrency(tx, orgId);
        });
        // A report reaching into the year still running waits for its LAST year to end.
        return { ok: true, place: where, currency, waitUntil: yearEndWait(lastYear, now) };
      });
      if (!check.ok) {
        console.warn("report: ended at the start", { ...log, status: check.status, reason: check.reason });
        return { reportId, status: check.status };
      }
      place = check.place;
      const run = runner(check.place);

      // 1a. Count what the run will read (step 14): the size to confirm, and
      //     the "page 2 of 4" in the progress. A report of more than one year
      //     then waits for its starter's answer, unless they already said yes
      //     through the two-call fallback. Only a count and a status write
      //     that only moves a run still in progress, so it's safe to repeat.
      const ask = years > 1 && !confirmed;
      const planned = await step.do("count orders", DATABASE_STEP, () =>
        run(async (tx) => {
          const n = await countOrders(tx, orgId, year, years);
          await recordPlan(tx, orgId, reportId, n, ask);
          return n;
        }),
      );
      if (ask) {
        // The task is input_required now: tasks/get shows the form, and
        // tasks/update sends the answer here. The wait uses no CPU.
        let answer: unknown;
        try {
          answer = (await step.waitForEvent<ConfirmationPayload>("wait for confirmation", { type: CONFIRMATION_EVENT, timeout: CONFIRMATION_TIMEOUT })).payload;
        } catch {
          await step.do("mark confirmation expired", DATABASE_STEP, () =>
            run((tx) => endReport(tx, orgId, reportId, "expired", `nobody confirmed the size within ${CONFIRMATION_TIMEOUT}`)),
          );
          return { reportId, status: "expired" };
        }
        // Authority at run time: the answer is acted on only if it came from
        // the person who started the report AND they are still a member right
        // now, re-read in D1. A user removed while the task waited can't
        // confirm it: the task is cancelled with the reason instead.
        const decision = await step.do("check the confirmation", DATABASE_STEP, async (): Promise<"go" | "cancelled"> => {
          const cancel = async (reason: string): Promise<"cancelled"> => {
            await run((tx) => cancelReport(tx, orgId, reportId, reason));
            console.warn("report: cancelled at confirmation", { ...log, reason });
            return "cancelled";
          };
          const parsedAnswer = ConfirmationPayload.safeParse(answer);
          if (!parsedAnswer.success || parsedAnswer.data.userId !== envelope.userId) {
            return cancel("the confirmation didn't come from the person who started it");
          }
          if (!(await findMembership(this.env.AUTH_DB, envelope.userId, orgId))) return cancel(REMOVED_WHILE_WAITING);
          if (!parsedAnswer.data.confirmed) return cancel("the size wasn't confirmed");
          await run((tx) => markStep(tx, orgId, reportId, "confirmed: about to read the orders"));
          return "go";
        });
        if (decision === "cancelled") return { reportId, status: "cancelled" };
      }
      const totalPages = Math.max(1, Math.ceil(planned / ORDERS_PER_PAGE));

      // 2. The year still running: wait for it to end, using no CPU. The
      //    status write is the same every time, so it's safe to repeat.
      if (check.waitUntil) {
        const until = check.waitUntil;
        await step.do("mark waiting for year end", DATABASE_STEP, () =>
          run((tx) => markStep(tx, orgId, reportId, `waiting until ${until} for the year to end`, "waiting_for_year_end")),
        );
        await step.sleepUntil("wait for the year to end", new Date(until));
      }

      // 3. The year's orders, 100 per step. Each step only reads (plus the
      //    progress line), and its result is saved, so a retried or replayed
      //    page never counts an order twice: the cursor comes from the saved
      //    result of the page before it.
      const pages: PageTotals[] = [];
      let cursor: PageCursor | null = null;
      for (let n = 1; ; n++) {
        if (n > MAX_PAGES) {
          const reason = `the report covers more than ${MAX_PAGES * 100} orders, more than one report can read`;
          await step.do("mark too big", DATABASE_STEP, () => run((tx) => endReport(tx, orgId, reportId, "failed", reason)));
          return { reportId, status: "failed" };
        }
        const after: PageCursor | null = cursor;
        const page: PageTotals = await step.do(`read orders page ${n}`, DATABASE_STEP, () =>
          run(async (tx) => {
            // Progress for tasks/get's statusMessage. "about": orders may be
            // added between the count and the read.
            await markStep(tx, orgId, reportId, `reading orders, page ${n} of about ${totalPages}`);
            return readOrdersPage(tx, orgId, year, after, years);
          }),
        );
        pages.push(page);
        cursor = page.nextCursor;
        if (!cursor) break;
      }

      // 4. Pure arithmetic on the saved pages: the same pages always give the
      //    same report, so running it again changes nothing.
      const report = await step.do("compute totals", async () => mergePages(year, check.currency, pages, years));

      // 5. Authority at run time: re-check the starter is STILL a member right
      //    before the write. The save only moves a row that is still in
      //    progress, so a second run leaves the first run's totals in place.
      const status = await step.do("save report", DATABASE_STEP, async (): Promise<ReportStatus | "not_found"> => {
        const stillMember = await findMembership(this.env.AUTH_DB, envelope.userId, orgId);
        if (!stillMember) {
          await run((tx) => endReport(tx, orgId, reportId, "refused", "the person who started it is no longer a member of the company"));
          return "refused";
        }
        // Step 20: and the company's plan still covers it, right before the write.
        const planGone = await planNoLongerAllows(this.env, orgId, startedOn);
        if (planGone) {
          await run((tx) => endReport(tx, orgId, reportId, "refused", planGone));
          return "refused";
        }
        return (await run((tx) => saveReport(tx, orgId, reportId, report))) ?? "not_found";
      });
      console.log("report: saved", { ...log, status, pages: pages.length });
      if (status !== "awaiting_approval") return { reportId, status };

      // 6. Wait for an admin's approval, for up to 7 days. While it waits the
      //    instance is "waiting": it isn't running, uses no CPU, doesn't count
      //    toward the plan's concurrent instances, and survives redeploys.
      //    approve_report wakes it with instance.sendEvent(...). An event sent
      //    before the run got here is kept and delivered when it arrives.
      //    The wait throws when the time runs out, so it's caught here, not
      //    by the catch below (an expired report isn't a failed one).
      let approval: unknown;
      try {
        approval = (await step.waitForEvent<ApprovalPayload>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT })).payload;
      } catch {
        await step.do("mark expired", DATABASE_STEP, () =>
          run((tx) => closeAwaiting(tx, orgId, reportId, "expired", `no admin approved it within ${APPROVAL_TIMEOUT}`)),
        );
        console.warn("report: expired", log);
        return { reportId, status: "expired" };
      }

      // 7. Publish. Authority at run time: right before publishing, re-read
      //    in D1 that the approver is STILL an admin of this company and the
      //    starter is STILL a member. Either may have changed since the
      //    approval was sent (or since the report was started, days ago). If
      //    either lost the right, the run ends as refused, with the reason,
      //    and nothing is published. The publish only moves a report still
      //    awaiting approval, so running this step twice publishes it once.
      const published = await step.do("publish", DATABASE_STEP, async (): Promise<ReportStatus | "not_found"> => {
        const refuse = async (reason: string): Promise<"refused"> => {
          await run((tx) => closeAwaiting(tx, orgId, reportId, "refused", reason));
          console.warn("report: refused at publish", { ...log, reason });
          return "refused";
        };
        const parsedApproval = ApprovalPayload.safeParse(approval);
        if (!parsedApproval.success) return refuse("the approval didn't say who approved it");
        const { approverId } = parsedApproval.data;

        const approver = await findMembership(this.env.AUTH_DB, approverId, orgId);
        if (approver?.role !== "admin") return refuse("the person who approved it is no longer an admin of the company");
        const starter = await findMembership(this.env.AUTH_DB, envelope.userId, orgId);
        if (!starter) return refuse("the person who started it is no longer a member of the company");

        return (await run((tx) => publishReport(tx, orgId, reportId, approverId))) ?? "not_found";
      });
      console.log("report: publish step done", { ...log, status: published });
      return { reportId, status: published };
    } catch (error) {
      // A step ran out of retries (or failed for good). Record it on the row,
      // so get_report_status can say so, then let the run end as errored.
      console.error("report: failed", { ...log, ...safeErrorFields(error) });
      const where = place ?? (await step.do("find the company's database", DATABASE_STEP, () => findCompanyTier(this.env.AUTH_DB, orgId)));
      await step.do("mark failed", DATABASE_STEP, () =>
        runner(where)((tx) => endReport(tx, orgId, reportId, "failed", "a step kept failing after its retries; start the report again")),
      );
      throw error;
    }
  }
}
