import { introspectWorkflowInstance, type WorkflowInstanceIntrospector } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReportOutput } from "../src/report-workflow";
import {
  APPROVAL_EVENT,
  findReport,
  mergePages,
  ORDERS_PER_PAGE,
  publishReport,
  recordReport,
  ReportParams,
  saveReport,
  yearEndWait,
  type PageTotals,
  type ReportRecord,
  type SalesReport,
} from "../src/reports";
import { salesTotals } from "../src/sales";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql";
import { tenantDatabase } from "../src/tenant-db";
import { connectUser, reconnectUser, type ConnectedUser } from "./auth";
import { readReply, toolCall, type JsonRpcResponse } from "./mcp";
import { hasDatabase, owner } from "./owner";

// The generate_sales_report Workflow (step 13, prompt 3). The database tests
// run real Workflow instances in the test runtime and use the plugin's
// introspector to skip sleeps and retry delays, make a step fail on purpose,
// and wait for the run to end. Then they read the saved row back.

// ---------------------------------------------------------------------------
// Offline: the params, the merge and the year-end wait

const ENVELOPE = { orgId: "org-a", userId: "user-a", requestId: "req-1" };
const REPORT_ID = "11111111-1111-4111-8111-111111111111";

describe("ReportParams", () => {
  it("accepts the tenant envelope, a report id and a year", () => {
    expect(ReportParams.safeParse({ envelope: ENVELOPE, reportId: REPORT_ID, year: 2025 }).success).toBe(true);
  });

  it.each([
    ["no envelope", { reportId: REPORT_ID, year: 2025 }],
    ["an envelope without a company", { envelope: { userId: "u", requestId: "r" }, reportId: REPORT_ID, year: 2025 }],
    ["an extra company field", { envelope: ENVELOPE, reportId: REPORT_ID, year: 2025, orgId: "org-b" }],
    ["a report id that isn't a uuid", { envelope: ENVELOPE, reportId: "report-1", year: 2025 }],
    ["a year before 2000", { envelope: ENVELOPE, reportId: REPORT_ID, year: 1999 }],
    ["a year that isn't whole", { envelope: ENVELOPE, reportId: REPORT_ID, year: 2025.5 }],
  ])("refuses %s", (_, params) => {
    expect(ReportParams.safeParse(params).success).toBe(false);
  });
});

describe("mergePages", () => {
  const page = (fields: Partial<PageTotals>): PageTotals => ({
    orders: 0,
    units: 0,
    revenueCents: 0,
    months: [],
    products: [],
    customers: [],
    nextCursor: null,
    ...fields,
  });

  it("adds the pages up by month, product and customer, in whole cents", () => {
    const report = mergePages(2025, "USD", [
      page({
        months: [{ year: 2025, month: 1, orders: 2, units: 3, revenueCents: 10 }],
        products: [{ productId: 1, name: "Lamp", units: 3, revenueCents: 10 }],
        customers: [{ customerId: 7, name: "Sara", email: "sara@example.com", orders: 2, revenueCents: 10 }],
      }),
      page({
        months: [
          { year: 2025, month: 1, orders: 1, units: 1, revenueCents: 20 },
          { year: 2025, month: 12, orders: 1, units: 2, revenueCents: 70 },
        ],
        products: [
          { productId: 1, name: "Lamp", units: 1, revenueCents: 20 },
          { productId: 2, name: "Desk", units: 2, revenueCents: 70 },
        ],
        customers: [{ customerId: 7, name: "Sara", email: "sara@example.com", orders: 2, revenueCents: 90 }],
      }),
    ]);
    // 0.10 + 0.20 is exactly 0.30 here; adding floats would give 0.30000000000000004.
    expect(report.months[0]).toEqual({ year: 2025, month: 1, orders: 3, units: 4, revenue: 0.3 });
    expect(report.months).toHaveLength(12);
    expect(report.months[11]).toEqual({ year: 2025, month: 12, orders: 1, units: 2, revenue: 0.7 });
    expect(report).toMatchObject({ year: 2025, currency: "USD", orders: 4, units: 6, revenue: 1, pages: 2 });
    expect(report.topProducts).toEqual([
      { name: "Desk", units: 2, revenue: 0.7 },
      { name: "Lamp", units: 4, revenue: 0.3 },
    ]);
    expect(report.topCustomers).toEqual([{ name: "Sara", email: "sara@example.com", orders: 4, revenue: 1 }]);
  });

  it("ranks ties by name and keeps the top 10, whatever order the pages came in", () => {
    const products = Array.from({ length: 12 }, (_, i) => ({ productId: i, name: `P${String(i).padStart(2, "0")}`, units: 1, revenueCents: 100 }));
    const forwards = mergePages(2025, "USD", [page({ products })]);
    const backwards = mergePages(2025, "USD", [page({ products: [...products].reverse() })]);
    expect(forwards.topProducts).toHaveLength(10);
    expect(forwards.topProducts[0]?.name).toBe("P00");
    expect(backwards).toEqual(forwards);
  });

  it("gives an empty year twelve empty months", () => {
    const report = mergePages(2025, "USD", [page({})]);
    expect(report).toMatchObject({ orders: 0, units: 0, revenue: 0, topProducts: [], topCustomers: [] });
    expect(report.months.every((m) => m.orders === 0)).toBe(true);
  });
});

describe("yearEndWait", () => {
  const now = new Date("2026-12-04T10:00:00Z");
  it("doesn't wait for a past year", () => expect(yearEndWait(2025, now)).toBeNull());
  it("waits for the year still running until 1 January, UTC", () => expect(yearEndWait(2026, now)).toBe("2027-01-01T00:00:00.000Z"));
});

// ---------------------------------------------------------------------------
// With the database: real Workflow runs

let ivy: ConnectedUser; // an admin; her company has the demo data (167 orders in 2025)
let zed: ConnectedUser; // an admin of another company, also with the demo data
let rae: ConnectedUser; // added to Ivy's company as a member
let raeAtIvy: ConnectedUser; // Rae signed in again, choosing Ivy's company: her token is for it
const RAE_EMAIL = `rae-${crypto.randomUUID().slice(0, 8)}@example.com`;
const extraMembers: { userId: string; orgId: string }[] = [];

beforeAll(async () => {
  if (!hasDatabase) return;
  [ivy, zed, rae] = await Promise.all([connectUser("Report Ivy"), connectUser("Report Zed"), connectUser("Report Rae", { email: RAE_EMAIL })]);
  await owner().begin(async (tx) => {
    for (const company of [ivy, zed]) {
      for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [company.orgId, DEMO_ORG]);
    }
  });
  await addMember(rae, ivy.orgId, "member");
  raeAtIvy = await reconnectUser(RAE_EMAIL, ivy.orgId);
});

afterAll(async () => {
  if (!hasDatabase) return;
  await owner().begin(async (tx) => {
    for (const company of [ivy, zed, rae]) {
      for (const table of ["sales_reports", "order_items", "orders", "customers", "products", "categories", "company_settings"]) {
        await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [company.orgId]);
      }
    }
  });
  for (const member of extraMembers) await removeMember(member.userId, member.orgId);
});

const shared = { tier: "shared" as const, databaseBinding: "HYPERDRIVE" };
const runFor = (orgId: string) => tenantDatabase(env, { orgId, ...shared });

async function addMember(user: ConnectedUser, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)`)
    .bind(crypto.randomUUID(), orgId, user.userId, role, new Date().toISOString())
    .run();
  extraMembers.push({ userId: user.userId, orgId });
}

async function removeMember(userId: string, orgId: string): Promise<void> {
  await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(userId, orgId).run();
}

// Records the report row the way start_sales_report will (prompt 4) and
// returns its id.
async function recordFor(who: ConnectedUser, orgId: string, year: number): Promise<string> {
  const reportId = crypto.randomUUID();
  await runFor(orgId)((tx) => recordReport(tx, { orgId, userId: who.userId, requestId: crypto.randomUUID() }, reportId, year));
  return reportId;
}

// Starts a run with these params. The introspector is made BEFORE the run, so
// the test's changes (no sleeps, failing steps) apply from its first step.
async function startRun(
  params: ReportParams,
  modify: (m: Parameters<Parameters<WorkflowInstanceIntrospector["modify"]>[0]>[0]) => Promise<void> = async () => {},
): Promise<WorkflowInstanceIntrospector> {
  const instance = await introspectWorkflowInstance(env.GENERATE_SALES_REPORT, params.reportId);
  await instance.modify(async (m) => {
    await m.disableSleeps();
    await m.disableRetryDelays();
    await modify(m);
  });
  await env.GENERATE_SALES_REPORT.create({ id: params.reportId, params });
  return instance;
}

const paramsFor = (who: ConnectedUser, orgId: string, reportId: string, year: number): ReportParams => ({
  envelope: { orgId, userId: who.userId, requestId: crypto.randomUUID() },
  reportId,
  year,
});

async function rowOf(orgId: string, reportId: string): Promise<ReportRecord> {
  const record = await runFor(orgId)((tx) => findReport(tx, orgId, reportId));
  if (!record) throw new Error("report not found");
  return record;
}

// A whole run is a dozen round trips to Neon (about 20 s from here), and the
// full suite runs other files beside it, so these get more than the 30 s default.
describe.skipIf(!hasDatabase)("the generate_sales_report Workflow", { timeout: 90_000 }, () => {
  it("reads 2025 in pages of 100, saves totals that match get_sales_summary, and waits for approval", async () => {
    const reportId = await recordFor(ivy, ivy.orgId, 2025);
    await using instance = await startRun(paramsFor(ivy, ivy.orgId, reportId, 2025));
    // The run saves the report, then waits for an approval event: it doesn't
    // end. (Deployed, the engine calls such a run "waiting"; the local test
    // engine still says "running", so the tests wait for the save step.)
    expect(await instance.waitForStepResult({ name: "save report" })).toBe("awaiting_approval");

    const expected = await runFor(ivy.orgId)((tx) => salesTotals(tx, ivy.orgId, { from: "2025-01-01", to: "2025-12-31" }));
    const row = await rowOf(ivy.orgId, reportId);
    expect(row.status).toBe("awaiting_approval");
    expect(row.currentStep).toContain("waiting for an admin");
    const report = row.report as SalesReport;
    expect(report.orders).toBe(expected.orders);
    expect(report.units).toBe(expected.units_sold);
    expect(report.revenue).toBeCloseTo(Number(expected.revenue), 2);
    // 167 orders at 100 a page is two pages, and the second ends the run.
    expect(report.pages).toBe(Math.ceil(Number(expected.orders) / ORDERS_PER_PAGE));
    const page2 = (await instance.waitForStepResult({ name: "read orders page 2" })) as PageTotals;
    expect(page2.nextCursor).toBeNull();
    // The months add up to the year, and the rankings are filled in.
    expect(report.months.reduce((sum, m) => sum + m.orders, 0)).toBe(report.orders);
    expect(report.topProducts.length).toBeGreaterThan(0);
    expect(report.topCustomers.length).toBeGreaterThan(0);
    expect(report.topProducts.length).toBeLessThanOrEqual(10);
  });

  it("retries a page step that fails twice, and the report is still right", async () => {
    const reportId = await recordFor(ivy, ivy.orgId, 2025);
    await using instance = await startRun(paramsFor(ivy, ivy.orgId, reportId, 2025), async (m) => {
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon is waking up"), 2);
    });
    await instance.waitForStepResult({ name: "save report" });
    const expected = await runFor(ivy.orgId)((tx) => salesTotals(tx, ivy.orgId, { from: "2025-01-01", to: "2025-12-31" }));
    const report = (await rowOf(ivy.orgId, reportId)).report as SalesReport;
    // Page 1 was counted once, not three times.
    expect(report.orders).toBe(expected.orders);
    expect(report.revenue).toBeCloseTo(Number(expected.revenue), 2);
  });

  it("marks the report failed when a step keeps failing after its retries", async () => {
    const reportId = await recordFor(ivy, ivy.orgId, 2025);
    await using instance = await startRun(paramsFor(ivy, ivy.orgId, reportId, 2025), async (m) => {
      // 1 try + 3 retries, all failing.
      await m.mockStepError({ name: "read orders page 2" }, new Error("Neon is unreachable"), 4);
    });
    await instance.waitForStatus("errored");
    expect((await instance.getError()).message).toContain("Neon is unreachable");
    const row = await rowOf(ivy.orgId, reportId);
    expect(row).toMatchObject({ status: "failed", report: null });
    expect(row.refusedReason).toContain("kept failing");
  });

  it("waits for the year still running to end before reading it", async () => {
    const thisYear = new Date().getUTCFullYear();
    const reportId = await recordFor(ivy, ivy.orgId, thisYear);
    await using instance = await startRun(paramsFor(ivy, ivy.orgId, reportId, thisYear));
    await instance.waitForStepResult({ name: "save report" });
    const check = (await instance.waitForStepResult({ name: "check the request" })) as { waitUntil: string | null };
    expect(check.waitUntil).toBe(`${thisYear + 1}-01-01T00:00:00.000Z`);
    // The sleep was skipped in the test; the run then read the year as usual.
    expect((await rowOf(ivy.orgId, reportId)).status).toBe("awaiting_approval");
  });

  it("refuses a year that hasn't started", async () => {
    const year = new Date().getUTCFullYear() + 1;
    const reportId = await recordFor(ivy, ivy.orgId, year);
    await using instance = await startRun(paramsFor(ivy, ivy.orgId, reportId, year));
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ reportId, status: "refused" });
    expect((await rowOf(ivy.orgId, reportId)).refusedReason).toContain("hasn't started yet");
  });

  it("refuses the run when the person who started it was removed from the company", async () => {
    const dot = await connectUser("Report Dot");
    await addMember(dot, ivy.orgId, "member");
    const reportId = await recordFor(dot, ivy.orgId, 2025);
    await removeMember(dot.userId, ivy.orgId);

    await using instance = await startRun(paramsFor(dot, ivy.orgId, reportId, 2025));
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ reportId, status: "refused" });
    const row = await rowOf(ivy.orgId, reportId);
    expect(row).toMatchObject({ status: "refused", report: null });
    expect(row.refusedReason).toContain("no longer a member");
  });

  it("refuses to save when the starter is removed after the pages were read", async () => {
    const dot = await connectUser("Report Dot Two");
    await addMember(dot, ivy.orgId, "member");
    const reportId = await recordFor(dot, ivy.orgId, 2025);
    // Dot passed the first step's check while still a member (its saved
    // result is played back here), then an admin removed her while the
    // pages were being read. The save step must check again.
    await removeMember(dot.userId, ivy.orgId);
    await using instance = await startRun(paramsFor(dot, ivy.orgId, reportId, 2025), async (m) => {
      await m.mockStepResult({ name: "check the request" }, { ok: true, place: shared, currency: "USD", waitUntil: null });
    });
    await instance.waitForStatus("complete");
    expect(await instance.waitForStepResult({ name: "read orders page 2" })).toBeTruthy();
    expect(await instance.getOutput()).toEqual({ reportId, status: "refused" });
    expect((await rowOf(ivy.orgId, reportId)).report).toBeNull();
  });

  it("never touches another company's report, or another person's", async () => {
    const reportId = await recordFor(ivy, ivy.orgId, 2025);
    // Zed's envelope with Ivy's report id: row-level security hides the row.
    await using fromZed = await startRun(paramsFor(zed, zed.orgId, reportId, 2025));
    await fromZed.waitForStatus("complete");
    expect(await fromZed.getOutput()).toEqual({ reportId, status: "not_found" });

    // Rae is in Ivy's company, but didn't start this report.
    const second = await recordFor(ivy, ivy.orgId, 2025);
    await using fromRae = await startRun(paramsFor(rae, ivy.orgId, second, 2025));
    await fromRae.waitForStatus("complete");
    expect(await fromRae.getOutput()).toEqual({ reportId: second, status: "not_found" });

    for (const id of [reportId, second]) {
      expect(await rowOf(ivy.orgId, id)).toMatchObject({ status: "building", report: null, currentStep: "starting" });
    }
  });

  // Approval and publishing (prompt 5). Each test lets the run save the
  // report and pause at "wait for approval", changes who may do what, then
  // sends the approval event the way approve_report does.
  async function savedAndWaiting(starter: ConnectedUser, modify?: Parameters<typeof startRun>[1]) {
    const reportId = await recordFor(starter, ivy.orgId, 2025);
    const instance = await startRun(paramsFor(starter, ivy.orgId, reportId, 2025), modify);
    expect(await instance.waitForStepResult({ name: "save report" })).toBe("awaiting_approval");
    return { reportId, instance };
  }
  async function sendApproval(reportId: string, payload: unknown): Promise<void> {
    await (await env.GENERATE_SALES_REPORT.get(reportId)).sendEvent({ type: APPROVAL_EVENT, payload });
  }

  it("publishes the report once an admin approves it, recording who approved it", async () => {
    const { reportId, instance } = await savedAndWaiting(ivy);
    await using _ = instance;
    await sendApproval(reportId, { approverId: ivy.userId, requestId: "approve-1" });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ reportId, status: "published" } satisfies ReportOutput);
    expect(await rowOf(ivy.orgId, reportId)).toMatchObject({ status: "published", approvedBy: ivy.userId, currentStep: "published" });
    // Publishing again (a replayed step) changes nothing: still published,
    // still by the first approver.
    expect(await runFor(ivy.orgId)((tx) => publishReport(tx, ivy.orgId, reportId, rae.userId))).toBe("published");
    expect((await rowOf(ivy.orgId, reportId)).approvedBy).toBe(ivy.userId);
  });

  it("doesn't publish when the approver is demoted to member between approval and publish", async () => {
    const ada = await connectUser("Report Ada");
    await addMember(ada, ivy.orgId, "admin");
    const { reportId, instance } = await savedAndWaiting(ivy);
    await using _ = instance;
    // Ada, an admin, approves (approve_report accepted it: she was an admin a
    // moment ago). Before the publish step runs, another admin demotes her.
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(ada.userId, ivy.orgId).run();
    await sendApproval(reportId, { approverId: ada.userId, requestId: "approve-ada" });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ reportId, status: "refused" });
    const row = await rowOf(ivy.orgId, reportId);
    expect(row).toMatchObject({ status: "refused", approvedBy: null });
    expect(row.refusedReason).toBe("the person who approved it is no longer an admin of the company");
    const [published] = await owner()`SELECT published_at FROM public.sales_reports WHERE org_id = ${ivy.orgId} AND report_id = ${reportId}`;
    expect(published?.published_at).toBeNull();
  });

  it("doesn't publish when the person who started it was removed while it waited", async () => {
    const eve = await connectUser("Report Eve");
    await addMember(eve, ivy.orgId, "member");
    const { reportId, instance } = await savedAndWaiting(eve);
    await using _ = instance;
    await removeMember(eve.userId, ivy.orgId);
    await sendApproval(reportId, { approverId: ivy.userId, requestId: "approve-eve" });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ reportId, status: "refused" });
    expect((await rowOf(ivy.orgId, reportId)).refusedReason).toBe("the person who started it is no longer a member of the company");
  });

  it("refuses an approval that doesn't say who approved it", async () => {
    const { reportId, instance } = await savedAndWaiting(ivy);
    await using _ = instance;
    await sendApproval(reportId, { approved: true });
    await instance.waitForStatus("complete");
    expect((await rowOf(ivy.orgId, reportId)).status).toBe("refused");
  });

  it("expires when no admin approves it in time", async () => {
    const reportId = await recordFor(ivy, ivy.orgId, 2025);
    await using instance = await startRun(paramsFor(ivy, ivy.orgId, reportId, 2025), async (m) => {
      await m.forceEventTimeout({ name: "wait for approval" });
    });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ reportId, status: "expired" });
    const row = await rowOf(ivy.orgId, reportId);
    expect(row).toMatchObject({ status: "expired", approvedBy: null });
    expect(row.refusedReason).toContain("7 days");
  });

  it("saves a report once: saving again keeps the first totals", async () => {
    const reportId = await recordFor(ivy, ivy.orgId, 2025);
    const first = mergePages(2025, "USD", []);
    const second = { ...first, orders: 999 };
    expect(await runFor(ivy.orgId)((tx) => saveReport(tx, ivy.orgId, reportId, first))).toBe("awaiting_approval");
    expect(await runFor(ivy.orgId)((tx) => saveReport(tx, ivy.orgId, reportId, second))).toBe("awaiting_approval");
    expect((await rowOf(ivy.orgId, reportId)).report?.orders).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The tools, through /mcp, the way Claude and ChatGPT call them (prompt 4)

let nextId = 31000;
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}
const textOf = (reply: JsonRpcResponse) => (reply.result?.content as { text: string }[])[0]!.text;

interface StatusResult {
  report_id: string;
  year: number;
  status: string;
  current_step: string;
  run_status: string;
  finished: boolean;
  started_by_you: boolean;
  error: string | null;
  summary: { currency: string; revenue: number; orders: number; best_month: { month: string } | null; top_products: unknown[]; top_customers: unknown[] } | null;
}

// Calls get_report_status every 2 seconds, the way the model is told to,
// until the report has finished building (or 80 seconds have passed).
async function pollUntilFinished(user: ConnectedUser, reportId: string): Promise<{ result: StatusResult; text: string; polls: number }> {
  for (let polls = 1; ; polls++) {
    const reply = await call(user, "get_report_status", { report_id: reportId });
    const result = reply.result?.structuredContent as StatusResult;
    if (result.finished || polls >= 40) return { result, text: textOf(reply), polls };
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

// Calls get_report_status every 2 seconds until the report has this status.
async function pollUntilStatus(user: ConnectedUser, reportId: string, status: string): Promise<{ result: StatusResult; polls: number }> {
  for (let polls = 1; ; polls++) {
    const reply = await call(user, "get_report_status", { report_id: reportId });
    const result = reply.result?.structuredContent as StatusResult;
    if (result.status === status || polls >= 40) return { result, polls };
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

let raeReport: string; // the report Rae starts below, which Ivy then approves

describe.skipIf(!hasDatabase)("start_sales_report, get_report_status and approve_report, through /mcp", { timeout: 120_000 }, () => {
  it("starts a report, answers at once, and shows its progress until it's saved with a summary", async () => {
    // Rae is a member of Ivy's company, not an admin: any member may start a
    // report. Reports of 2025 still going from the tests above are closed
    // first, so this one is new.
    await owner()`
      UPDATE public.sales_reports SET status = 'failed', refused_reason = 'cleared by the tool test'
      WHERE org_id = ${ivy.orgId} AND year = 2025 AND status IN ('building', 'waiting_for_year_end', 'awaiting_approval')`;
    const started = await call(raeAtIvy, "start_sales_report", { year: 2025 });
    expect(started.result?.isError).toBeUndefined();
    const result = started.result?.structuredContent as { report_id: string; year: number; status: string; existing: boolean };
    expect(result).toMatchObject({ year: 2025, status: "building", existing: false });
    expect(textOf(started)).toContain("get_report_status");

    const first = await call(raeAtIvy, "get_report_status", { report_id: result.report_id });
    expect(first.result?.structuredContent).toMatchObject({ report_id: result.report_id, started_by_you: true });

    const { result: done, text } = await pollUntilFinished(raeAtIvy, result.report_id);
    expect(done).toMatchObject({ status: "awaiting_approval", finished: true, error: null });
    expect(done.current_step).toContain("waiting for an admin");
    const expected = await runFor(ivy.orgId)((tx) => salesTotals(tx, ivy.orgId, { from: "2025-01-01", to: "2025-12-31" }));
    expect(done.summary?.orders).toBe(expected.orders);
    expect(done.summary?.revenue).toBeCloseTo(Number(expected.revenue), 2);
    expect(done.summary?.best_month).not.toBeNull();
    expect(done.summary?.top_products.length).toBeLessThanOrEqual(3);
    expect(text).toContain("Revenue USD");
    expect(text).toContain("waits for a company admin");

    // An admin of the same company sees it too, so she can approve it.
    const fromIvy = await call(ivy, "get_report_status", { report_id: result.report_id });
    expect(fromIvy.result?.structuredContent).toMatchObject({ status: "awaiting_approval", started_by_you: false });
    raeReport = result.report_id;
  });

  it("refuses approve_report for a member, with a 403 the model can explain", async () => {
    const reply = await call(raeAtIvy, "approve_report", { report_id: raeReport });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("Forbidden (403): only company admins can approve reports");
    expect((await rowOf(ivy.orgId, raeReport)).status).toBe("awaiting_approval");
  });

  it("lets an admin approve a member's report: the run re-checks and publishes it", async () => {
    const reply = await call(ivy, "approve_report", { report_id: raeReport });
    expect(reply.result?.isError).toBeUndefined();
    expect(reply.result?.structuredContent).toEqual({ report_id: raeReport, status: "awaiting_approval", approval_sent: true });
    expect(textOf(reply)).toContain("get_report_status");

    const { result } = await pollUntilStatus(ivy, raeReport, "published");
    expect(result).toMatchObject({ status: "published", current_step: "published", error: null });
    expect((await rowOf(ivy.orgId, raeReport)).approvedBy).toBe(ivy.userId);

    // Approving again changes nothing.
    const again = await call(ivy, "approve_report", { report_id: raeReport });
    expect(again.result?.isError).toBeUndefined();
    expect(again.result?.structuredContent).toMatchObject({ status: "published", approval_sent: false });
    expect(textOf(again)).toContain("already published");
  });

  it("won't approve a report that isn't awaiting approval yet", async () => {
    const reportId = await recordFor(ivy, ivy.orgId, 2022);
    const reply = await call(ivy, "approve_report", { report_id: reportId });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("is building, not awaiting approval");
  });

  it("returns the report already going for that year instead of starting a second", async () => {
    const [a, b] = await Promise.all([call(ivy, "start_sales_report", { year: 2024 }), call(ivy, "start_sales_report", { year: 2024 })]);
    const ids = [a, b].map((reply) => (reply.result?.structuredContent as { report_id: string }).report_id);
    expect(ids[0]).toBe(ids[1]);
    expect([a, b].map((reply) => (reply.result?.structuredContent as { existing: boolean }).existing).sort()).toEqual([false, true]);
    const [row] = await owner()`SELECT count(*)::int AS n FROM public.sales_reports WHERE org_id = ${ivy.orgId} AND year = 2024`;
    expect(row?.n).toBe(1);
  });

  it("refuses a year that hasn't started, and a year outside 2000 to 2100", async () => {
    const next = new Date().getUTCFullYear() + 1;
    const future = await call(ivy, "start_sales_report", { year: next });
    expect(future.result?.isError).toBe(true);
    expect(textOf(future)).toContain("hasn't started yet");
    const tooOld = await call(ivy, "start_sales_report", { year: 1999 });
    expect(JSON.stringify(tooOld)).toContain("before 2000");
  });

  it("tells another company's user there's no such report, and never shows them anything of it", async () => {
    const reportId = await recordFor(ivy, ivy.orgId, 2023);
    for (const tool of ["get_report_status", "approve_report"]) {
      // Zed is an admin of his own company; Ivy's report isn't there.
      const reply = await call(zed, tool, { report_id: reportId });
      expect(reply.result?.isError, tool).toBe(true);
      expect(textOf(reply), tool).toBe(`No report ${reportId} in this company. Check the id that start_sales_report returned.`);
      expect(reply.result?.structuredContent, tool).toBeUndefined();
    }
    expect((await rowOf(ivy.orgId, reportId)).status).toBe("building");
  });

  it("refuses a report id that isn't a uuid", async () => {
    const reply = await call(ivy, "get_report_status", { report_id: "report-1" });
    expect(JSON.stringify(reply)).toContain("report_id must be the id start_sales_report returned");
  });
});
