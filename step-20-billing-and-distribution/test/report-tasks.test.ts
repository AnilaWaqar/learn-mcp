import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONFIRM_KEY, TASK_POLL_INTERVAL_MS, TASK_TTL_MS, TASKS_EXTENSION, taskFor } from "../src/report-tools";
import { REMOVED_WHILE_WAITING } from "../src/report-workflow";
import { CONFIRMATION_EVENT, endReport, mergePages, recordReport, type ReportRecord, type ReportStatus } from "../src/reports";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql";
import { tenantDatabase } from "../src/tenant-db";
import { UNTRUSTED_NOTE } from "../src/untrusted";
import { connectUser, reconnectUser, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply, sendConfirmed, type JsonRpcResponse } from "./mcp";
import { hasDatabase, owner } from "./owner";

// The Tasks extension (step 14, prompts 3 and 4): generate_sales_report returns
// a task handle only to a client that declared Tasks on that request, tasks/get
// maps the report row and its run to the task's status, another company's task
// id is "not found", and a client without Tasks still gets the step 13 answer.
// Prompt 4: a report of more than one year waits in input_required for its
// starter's confirmation (tasks/update), and tasks/cancel terminates the run.

const WITH_TASKS = { extensions: { [TASKS_EXTENSION]: {} } };
// A client with Tasks that can also answer a form elicitation.
const WITH_TASKS_AND_FORMS = { ...WITH_TASKS, elicitation: { form: {} } };
const NOT_FOUND = "Failed to retrieve task: Task not found";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let ivy: ConnectedUser; // an admin; her company has the demo data
let zed: ConnectedUser; // an admin of another company
let rae: ConnectedUser; // a member of Ivy's company (not an admin), signed in for it
const RAE_EMAIL = `task-rae-${crypto.randomUUID().slice(0, 8)}@example.com`;
const extraMembers: { userId: string; orgId: string }[] = [];
let nextId = 47000;

async function addMember(userId: string, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)`)
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
  extraMembers.push({ userId, orgId });
}
async function removeMember(userId: string, orgId: string): Promise<void> {
  await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(userId, orgId).run();
}

beforeAll(async () => {
  [ivy, zed] = await Promise.all([connectUser("Task Ivy"), connectUser("Task Zed")]);
  const raeHome = await connectUser("Task Rae", { email: RAE_EMAIL });
  await addMember(raeHome.userId, ivy.orgId, "member");
  rae = await reconnectUser(RAE_EMAIL, ivy.orgId);
  if (!hasDatabase) return;
  await owner().begin(async (tx) => {
    for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [ivy.orgId, DEMO_ORG]);
  });
});

afterAll(async () => {
  for (const member of extraMembers) await removeMember(member.userId, member.orgId);
  if (!hasDatabase) return;
  await owner().begin(async (tx) => {
    for (const company of [ivy, zed]) {
      for (const table of ["sales_reports", "order_items", "orders", "customers", "products", "categories", "company_settings"]) {
        await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [company.orgId]);
      }
    }
  });
});

// A request as a client sends it; `capabilities` is what it declares in _meta.
async function rpc(user: ConnectedUser, method: string, params: Record<string, unknown>, capabilities: Record<string, unknown> = {}) {
  // Mcp-Name repeats the tool name (tools/call) or the task id (tasks/*):
  // the HTTP transport refuses a request whose header and body disagree.
  const name = method === "tools/call" ? params.name : method.startsWith("tasks/") ? params.taskId : undefined;
  const headers = { ...bearer(user.token), ...(name === undefined ? {} : { "Mcp-Name": String(name) }) };
  return readReply(await exports.default.fetch(mcpRequest(nextId++, method, params, headers, capabilities)));
}
const callTool = (user: ConnectedUser, tool: string, args: Record<string, unknown>, capabilities?: Record<string, unknown>) =>
  rpc(user, "tools/call", { name: tool, arguments: args }, capabilities);
const getTask = (user: ConnectedUser, taskId: string, capabilities: Record<string, unknown> = WITH_TASKS) =>
  rpc(user, "tasks/get", { taskId }, capabilities);
const updateTask = (user: ConnectedUser, taskId: string, inputResponses: Record<string, unknown>) =>
  rpc(user, "tasks/update", { taskId, inputResponses }, WITH_TASKS);
const cancelTask = (user: ConnectedUser, taskId: string) => rpc(user, "tasks/cancel", { taskId }, WITH_TASKS);
const accept = (confirm: boolean) => ({ [CONFIRM_KEY]: { action: "accept", content: { confirm: confirm ? "yes" : "no" } } });
const textOf = (reply: JsonRpcResponse) => (reply.result?.content as { text: string }[])[0]!.text;

// ---------------------------------------------------------------------------
// Offline: discovery, the capability check and the status mapping

describe("the Tasks extension, without the database", () => {
  it("is listed in server/discover, beside the skills extension", async () => {
    const reply = await rpc(ivy, "server/discover", {});
    const extensions = (reply.result?.capabilities as { extensions?: Record<string, unknown> }).extensions;
    expect(extensions?.[TASKS_EXTENSION]).toEqual({});
    expect(extensions?.["io.modelcontextprotocol/skills"]).toBeDefined();
  });

  it("refuses tasks/get with -32021 when the request didn't declare Tasks", async () => {
    // The transport sends -32021 with HTTP 400, so the body is read directly
    // (readReply throws on any status but 200).
    const taskId = crypto.randomUUID();
    const response = await exports.default.fetch(
      mcpRequest(nextId++, "tasks/get", { taskId }, { ...bearer(ivy.token), "Mcp-Name": taskId }, {}),
    );
    expect(response.status).toBe(400);
    const reply = (await response.json()) as JsonRpcResponse & { error: { data?: unknown } };
    expect(reply.error.code).toBe(-32021);
    expect(reply.error.data).toEqual({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
    expect(reply.result).toBeUndefined();
  });

  it.each(["tasks/update", "tasks/cancel"])("refuses %s with -32021 too when the request didn't declare Tasks", async (method) => {
    const taskId = crypto.randomUUID();
    const params = method === "tasks/update" ? { taskId, inputResponses: {} } : { taskId };
    const response = await exports.default.fetch(mcpRequest(nextId++, method, params, { ...bearer(ivy.token), "Mcp-Name": taskId }, {}));
    expect(response.status).toBe(400);
    expect(((await response.json()) as JsonRpcResponse).error?.code).toBe(-32021);
  });

  it("answers a task id that can't be one of ours with -32602, without asking the database", async () => {
    const reply = await getTask(ivy, "report-1");
    expect(reply.error).toMatchObject({ code: -32602, message: NOT_FOUND });
  });

  const record = (status: ReportStatus, fields: Partial<ReportRecord> = {}): ReportRecord => ({
    reportId: "11111111-1111-4111-8111-111111111111",
    requestedBy: "user-a",
    year: 2025,
    status,
    currentStep: status === "building" ? "reading orders page 1" : status,
    report: null,
    refusedReason: null,
    approvedBy: null,
    years: 1,
    plannedOrders: null,
    createdAt: new Date("2026-12-04T10:00:00Z"),
    updatedAt: new Date("2026-12-04T10:00:05Z"),
    ...fields,
  });

  it("gives every task its id, timestamps, ttlMs and pollIntervalMs", () => {
    expect(taskFor(record("building"), "running", "user-a")).toMatchObject({
      taskId: "11111111-1111-4111-8111-111111111111",
      createdAt: "2026-12-04T10:00:00.000Z",
      lastUpdatedAt: "2026-12-04T10:00:05.000Z",
      ttlMs: TASK_TTL_MS,
      pollIntervalMs: TASK_POLL_INTERVAL_MS,
    });
    expect(TASK_TTL_MS).toBe(8 * 24 * 60 * 60 * 1000);
  });

  it.each([
    ["building", "running", "Still building"],
    ["waiting_for_year_end", "waiting", "Waiting for 2025 to end"],
    ["awaiting_approval", "waiting", "approve_report"],
  ] as const)("maps %s to working, saying what it waits for", (status, run, message) => {
    const task = taskFor(record(status), run, "user-a");
    expect(task.status).toBe("working");
    expect(task.statusMessage).toContain(message);
    expect("result" in task).toBe(false);
  });

  it("maps awaiting_confirmation to input_required, with one form that states the size", () => {
    const task = taskFor(record("awaiting_confirmation", { years: 2, plannedOrders: 340 }), "waiting", "user-a");
    expect(task.status).toBe("input_required");
    if (task.status !== "input_required") return;
    expect(Object.keys(task.inputRequests)).toEqual([CONFIRM_KEY]);
    const form = task.inputRequests[CONFIRM_KEY]!;
    expect(form.method).toBe("elicitation/create");
    expect(form.params.mode).toBe("form");
    expect(form.params.message).toContain("2 years (2025 to 2026): 340 orders, read in 4 pages");
    expect(form.params.requestedSchema).toMatchObject({ type: "object", required: ["confirm"], properties: { confirm: { type: "string", oneOf: [{ const: "yes" }, { const: "no" }] } } });
  });

  it("maps cancelled to cancelled, with the reason", () => {
    const task = taskFor(record("cancelled", { refusedReason: "cancelled by a company admin" }), "terminated", "user-a");
    expect(task).toMatchObject({ status: "cancelled", statusMessage: "Cancelled: cancelled by a company admin." });
  });

  it("maps published to completed, with get_report_status's answer as the result", () => {
    const task = taskFor(record("published", { report: mergePages(2025, "USD", []), approvedBy: "user-b" }), "complete", "user-a");
    expect(task.status).toBe("completed");
    if (task.status !== "completed") return;
    expect(task.result.isError).toBeUndefined();
    expect(task.result.structuredContent).toMatchObject({ status: "published", finished: true, started_by_you: true, error: null });
    expect(task.result.structuredContent.summary).toMatchObject({ currency: "USD", orders: 0 });
    expect(task.result.content[0]?.text).toContain("Approved and published.");
    // It names customers and products: marked as untrusted data (step 16).
    expect(task.result.content.at(-1)?.text).toBe(UNTRUSTED_NOTE);
    // ...and the saved report itself: every month and the top 10 lists.
    expect(task.result.structuredContent.report?.months).toHaveLength(12);
  });

  it.each(["refused", "expired", "failed"] as const)("maps %s to completed with isError, never to failed", (status) => {
    const task = taskFor(record(status, { refusedReason: `it was ${status}` }), "complete", "user-a");
    expect(task.status).toBe("completed");
    if (task.status !== "completed") return;
    expect(task.result.isError).toBe(true);
    expect(task.result.structuredContent).toMatchObject({ status, error: `it was ${status}` });
  });

  it("maps a run that stopped before saving to completed with isError", () => {
    const task = taskFor(record("building"), "errored", "user-a");
    expect(task.status).toBe("completed");
    if (task.status !== "completed") return;
    expect(task.result.isError).toBe(true);
    expect(task.result.structuredContent.error).toBe("the run stopped before it could save the report");
  });
});

// ---------------------------------------------------------------------------
// With the database: the tool and tasks/get through /mcp

const runFor = (orgId: string) => tenantDatabase(env, { orgId, tier: "shared", databaseBinding: "HYPERDRIVE" });

interface TaskReply {
  taskId: string;
  status: string;
  statusMessage?: string;
  result?: { content: { text: string }[]; structuredContent: Record<string, unknown>; isError?: boolean };
}

// Polls tasks/get every 2 seconds, as a client would at pollIntervalMs, until
// `done` says so (or 90 seconds have passed).
async function pollTask(user: ConnectedUser, taskId: string, done: (task: TaskReply) => boolean): Promise<TaskReply> {
  for (let polls = 1; ; polls++) {
    const reply = await getTask(user, taskId);
    expect(reply.error).toBeUndefined();
    const task = reply.result as unknown as TaskReply;
    if (done(task) || polls >= 45) return task;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

describe.skipIf(!hasDatabase)("generate_sales_report and tasks/get, through /mcp", { timeout: 180_000 }, () => {
  let taskId: string;

  it("gives a client without Tasks the ordinary answer, which get_report_status can follow", async () => {
    const reply = await callTool(ivy, "generate_sales_report", { year: 2024 });
    expect(reply.result?.isError).toBeUndefined();
    expect(reply.result?.resultType).not.toBe("task");
    expect(reply.result?.taskId).toBeUndefined();
    const started = reply.result?.structuredContent as { report_id: string; status: string; existing: boolean };
    expect(started).toMatchObject({ year: 2024, status: "building", existing: false });
    expect(textOf(reply)).toContain("get_report_status");
    const status = await callTool(ivy, "get_report_status", { report_id: started.report_id });
    expect(status.result?.structuredContent).toMatchObject({ report_id: started.report_id, year: 2024, started_by_you: true });
  });

  it("gives a client that declared Tasks a task handle at once, backed by a saved row", async () => {
    const reply = await callTool(ivy, "generate_sales_report", { year: 2025 }, WITH_TASKS);
    const handle = reply.result as Record<string, unknown>;
    expect(handle).toMatchObject({ resultType: "task", status: "working", ttlMs: TASK_TTL_MS, pollIntervalMs: TASK_POLL_INTERVAL_MS });
    expect(handle.taskId).toMatch(UUID);
    expect(new Date(handle.createdAt as string).toISOString()).toBe(handle.createdAt);
    expect(typeof handle.statusMessage).toBe("string");
    expect(handle.structuredContent).toBeUndefined();
    taskId = handle.taskId as string;
    // The task id is the report id: the row exists before the handle is sent.
    const [row] = await owner()`SELECT year, status FROM public.sales_reports WHERE org_id = ${ivy.orgId} AND report_id = ${taskId}`;
    expect(row).toMatchObject({ year: 2025 });

    // The same year again, with Tasks: the report already going, same task.
    const again = await callTool(ivy, "generate_sales_report", { year: 2025 }, WITH_TASKS);
    expect(again.result?.taskId).toBe(taskId);
  });

  it("follows the task with tasks/get until it waits for approval, and get_report_status agrees", async () => {
    const waiting = await pollTask(ivy, taskId, (task) => task.statusMessage?.includes("approve_report") ?? false);
    expect(waiting).toMatchObject({ taskId, status: "working", resultType: "complete" });
    expect(waiting.statusMessage).toContain("approve_report");
    // The fallback reads the same report.
    const status = await callTool(ivy, "get_report_status", { report_id: taskId });
    expect(status.result?.structuredContent).toMatchObject({ status: "awaiting_approval" });
  });

  it("completes once an admin approves it, with exactly what get_report_status answers", async () => {
    const approval = await callTool(ivy, "approve_report", { report_id: taskId });
    expect(approval.result?.structuredContent).toMatchObject({ approval_sent: true });
    const done = await pollTask(ivy, taskId, (task) => task.status !== "working");
    expect(done.status).toBe("completed");
    expect(done.result?.isError).toBeUndefined();
    expect(done.result?.structuredContent).toMatchObject({ status: "published", finished: true });
    const status = await callTool(ivy, "get_report_status", { report_id: taskId });
    // get_report_status's whole answer, plus the saved report (prompt 4).
    const { report, ...rest } = done.result?.structuredContent as { report: { months: unknown[]; topProducts: unknown[] } };
    expect(rest).toEqual(status.result?.structuredContent);
    expect(report.months).toHaveLength(12);
    expect(report.topProducts.length).toBeGreaterThan(0);
    expect(done.result?.content[0]?.text).toBe(textOf(status));
  });

  it("completes with isError when the report ended without being published", async () => {
    const reportId = crypto.randomUUID();
    await runFor(ivy.orgId)(async (tx) => {
      await recordReport(tx, { orgId: ivy.orgId, userId: ivy.userId, requestId: crypto.randomUUID() }, reportId, 2021);
      await endReport(tx, ivy.orgId, reportId, "failed", "a step kept failing");
    });
    const reply = await getTask(ivy, reportId);
    expect(reply.result).toMatchObject({ taskId: reportId, status: "completed", result: { isError: true } });
  });

  it("tells another company the task doesn't exist, exactly as for an unknown id", async () => {
    const foreign = await getTask(zed, taskId);
    const unknown = await getTask(zed, crypto.randomUUID());
    expect(foreign.error).toEqual({ code: -32602, message: NOT_FOUND });
    expect(unknown.error).toEqual(foreign.error);
    expect(JSON.stringify(foreign)).not.toContain(ivy.orgId);
  });
});

// ---------------------------------------------------------------------------
// Prompt 4: confirming a report of more than one year, and cancelling

describe.skipIf(!hasDatabase)("input_required, tasks/update and tasks/cancel, through /mcp", { timeout: 180_000 }, () => {
  let twoYears: string; // 2024 to 2025, started by Ivy with Tasks and forms

  it("asks a client without Tasks to confirm first (two calls), and starts nothing until it does", async () => {
    // Step 16: the second call carries the sealed confirmation_token the
    // first one gave, not a confirm: true the model could send unasked.
    const first = await callTool(ivy, "generate_sales_report", { year: 2022, years: 2 });
    expect(first.result?.isError).toBe(true);
    expect(textOf(first)).toContain("Not done yet");
    expect(textOf(first)).toContain("Build a 2-year sales report (2022 to 2023)");
    const token = (first.result?.structuredContent as { confirmation_token: string }).confirmation_token;
    const [none] = await owner()`SELECT count(*)::int AS n FROM public.sales_reports WHERE org_id = ${ivy.orgId} AND year = 2022 AND years = 2`;
    expect(none?.n).toBe(0);

    const second = await callTool(ivy, "generate_sales_report", { year: 2022, years: 2, confirmation_token: token });
    const started = second.result?.structuredContent as { report_id: string; existing: boolean };
    expect(started).toMatchObject({ existing: false });
    // Already confirmed: once the run has counted, it goes on without asking.
    let status: { years: number; planned_orders: number | null; status: string } | undefined;
    for (let polls = 0; polls < 45 && (status?.planned_orders ?? null) === null; polls++) {
      if (polls > 0) await new Promise((resolve) => setTimeout(resolve, 2000));
      status = (await callTool(ivy, "get_report_status", { report_id: started.report_id })).result?.structuredContent as typeof status;
    }
    expect(status).toMatchObject({ years: 2 });
    expect(status?.planned_orders).not.toBeNull();
    expect(status?.status).not.toBe("awaiting_confirmation");
  });

  it("asks a client with Tasks but no form elicitation the same way: no task to answer", async () => {
    const reply = await callTool(ivy, "generate_sales_report", { year: 2022, years: 3 }, WITH_TASKS);
    expect(reply.result?.resultType).not.toBe("task");
    // Step 16: the sealed two-call confirmation (src/confirm.ts).
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.structuredContent).toMatchObject({ confirmation_required: true });
    expect(textOf(reply)).toContain("Build a 3-year sales report (2022 to 2024)");
  });

  it("moves a task of more than one year to input_required, with the size in the form", async () => {
    const reply = await callTool(ivy, "generate_sales_report", { year: 2024, years: 2 }, WITH_TASKS_AND_FORMS);
    expect(reply.result).toMatchObject({ resultType: "task", status: "working" });
    twoYears = reply.result?.taskId as string;
    const waiting = await pollTask(ivy, twoYears, (task) => task.status !== "working");
    expect(waiting.status).toBe("input_required");
    const form = (waiting as unknown as { inputRequests: Record<string, { params: { message: string } }> }).inputRequests[CONFIRM_KEY];
    const [count] = await owner()`
      SELECT count(*)::int AS n FROM public.orders
      WHERE org_id = ${ivy.orgId} AND order_date BETWEEN '2024-01-01' AND '2025-12-31'`;
    expect(form?.params.message).toContain(`2 years (2024 to 2025): ${count?.n} orders`);
    // The fallback sees it too, and says what it waits for.
    const status = await callTool(ivy, "get_report_status", { report_id: twoYears });
    expect(status.result?.structuredContent).toMatchObject({ status: "awaiting_confirmation", years: 2, planned_orders: count?.n, finished: false });
  });

  it("takes the answer only from the person who started it, in the same company", async () => {
    // Another company: the task doesn't exist for them.
    const foreign = await updateTask(zed, twoYears, accept(true));
    expect(foreign.error).toEqual({ code: -32602, message: "Failed to update task: Task not found" });
    // Same company, another person: refused, and nothing sent.
    const other = await updateTask(rae, twoYears, accept(true));
    expect(other.error?.code).toBe(-32602);
    expect(other.error?.message).toContain("only the person who started this report");
    expect((await getTask(ivy, twoYears)).result?.status).toBe("input_required");
    // An answer to a question that was never asked is ignored.
    const stray = await updateTask(ivy, twoYears, { "not-a-question": { action: "accept", content: { confirm: "yes" } } });
    expect(stray.error).toBeUndefined();
    expect((await getTask(ivy, twoYears)).result?.status).toBe("input_required");
  });

  it("goes on once the starter confirms, reading both years with progress, then waits for approval", async () => {
    const ack = await updateTask(ivy, twoYears, accept(true));
    expect(ack.error).toBeUndefined();
    expect(ack.result).toMatchObject({ resultType: "complete" });
    const saved = await pollTask(ivy, twoYears, (task) => task.statusMessage?.includes("approve_report") ?? false);
    expect(saved.status).toBe("working");
    const [row] = await owner()`SELECT status, report FROM public.sales_reports WHERE org_id = ${ivy.orgId} AND report_id = ${twoYears}`;
    expect(row?.status).toBe("awaiting_approval");
    // 24 months, 2024 first; the pages' progress was written as it went.
    const report = row?.report as { years: number; months: { year: number; month: number }[] };
    expect(report.years).toBe(2);
    expect(report.months).toHaveLength(24);
    expect(report.months[12]).toMatchObject({ year: 2025, month: 1 });
  });

  it("refuses tasks/cancel from another company, and from a member who didn't start it", async () => {
    const foreign = await cancelTask(zed, twoYears);
    expect(foreign.error).toEqual({ code: -32602, message: "Failed to cancel task: Task not found" });
    const member = await cancelTask(rae, twoYears);
    expect(member.error?.message).toContain("only the person who started this report or a company admin");
    expect((await getTask(ivy, twoYears)).result?.status).toBe("working");
  });

  it("cancels a task: the Workflow run is terminated and the task says cancelled", async () => {
    const ack = await cancelTask(ivy, twoYears);
    expect(ack.error).toBeUndefined();
    expect((await (await env.GENERATE_SALES_REPORT.get(twoYears)).status()).status).toBe("terminated");
    const task = await getTask(ivy, twoYears);
    expect(task.result).toMatchObject({ status: "cancelled", statusMessage: "Cancelled: cancelled by the person who started it." });
    // The fallback agrees, and approving it now is refused.
    const status = await callTool(ivy, "get_report_status", { report_id: twoYears });
    expect(status.result?.structuredContent).toMatchObject({ status: "cancelled", finished: true, error: "cancelled by the person who started it" });
    expect((await callTool(ivy, "approve_report", { report_id: twoYears })).result?.isError).toBe(true);
    // Cancelling again changes nothing.
    expect((await cancelTask(ivy, twoYears)).error).toBeUndefined();
  });

  it("cancels the task when the starter says no", async () => {
    const reply = await callTool(ivy, "generate_sales_report", { year: 2023, years: 2 }, WITH_TASKS_AND_FORMS);
    const taskId = reply.result?.taskId as string;
    await pollTask(ivy, taskId, (task) => task.status !== "working");
    expect((await updateTask(ivy, taskId, { [CONFIRM_KEY]: { action: "decline" } })).error).toBeUndefined();
    const done = await pollTask(ivy, taskId, (task) => task.status !== "input_required");
    expect(done).toMatchObject({ status: "cancelled", statusMessage: "Cancelled: the size wasn't confirmed." });
  });

  it("cancels with the cancel_sales_report tool too, for clients without Tasks, under the same rule", async () => {
    // A client without Tasks (Claude and ChatGPT today) starts a report and
    // gets a report_id; cancel_sales_report is its tasks/cancel.
    const started = await callTool(ivy, "generate_sales_report", { year: 2021 });
    const reportId = (started.result?.structuredContent as { report_id: string }).report_id;
    // Another company: not found, and the run is left alone.
    const foreign = await callTool(zed, "cancel_sales_report", { report_id: reportId });
    expect(foreign.result?.isError).toBe(true);
    expect(textOf(foreign)).toContain("No report");
    // Same company, a member who didn't start it: refused.
    const member = await callTool(rae, "cancel_sales_report", { report_id: reportId });
    expect(member.result?.isError).toBe(true);
    expect(textOf(member)).toContain("Forbidden (403)");
    const [still] = await owner()`SELECT status FROM public.sales_reports WHERE org_id = ${ivy.orgId} AND report_id = ${reportId}`;
    expect(still?.status).not.toBe("cancelled");
    // The starter: the run is terminated and the report says cancelled.
    // Confirmed through the two-call fallback (step 16).
    const cancelled = await sendConfirmed((args) => callTool(ivy, "cancel_sales_report", args), { report_id: reportId });
    expect(cancelled.result?.isError).toBeUndefined();
    expect(cancelled.result?.structuredContent).toEqual({ report_id: reportId, status: "cancelled", cancelled: true });
    expect((await (await env.GENERATE_SALES_REPORT.get(reportId)).status()).status).toBe("terminated");
    const status = await callTool(ivy, "get_report_status", { report_id: reportId });
    expect(status.result?.structuredContent).toMatchObject({ status: "cancelled", error: "cancelled by the person who started it" });
    // Again: nothing changes.
    const again = await callTool(ivy, "cancel_sales_report", { report_id: reportId });
    expect(again.result?.structuredContent).toEqual({ report_id: reportId, status: "cancelled", cancelled: false });
  });

  it("cancels, instead of continuing, a task whose starter was removed while it waited for the answer", async () => {
    // Authority at run time (the submission checklist). Dot, a member, starts
    // a two-year report; it waits in input_required for her answer.
    const dotEmail = `task-dot-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const dotHome = await connectUser("Task Dot", { email: dotEmail });
    await addMember(dotHome.userId, ivy.orgId, "member");
    const dot = await reconnectUser(dotEmail, ivy.orgId);
    const reply = await callTool(dot, "generate_sales_report", { year: 2021, years: 2 }, WITH_TASKS_AND_FORMS);
    const taskId = reply.result?.taskId as string;
    expect((await pollTask(dot, taskId, (task) => task.status !== "working")).status).toBe("input_required");

    // Her answer is on its way when an admin removes her: the run gets it
    // after she lost the right (sent here the way tasks/update sends it).
    await removeMember(dotHome.userId, ivy.orgId);
    await (await env.GENERATE_SALES_REPORT.get(taskId)).sendEvent({
      type: CONFIRMATION_EVENT,
      payload: { userId: dotHome.userId, requestId: "answer-before-removal", confirmed: true },
    });
    const done = await pollTask(ivy, taskId, (task) => task.status !== "input_required");
    expect(done).toMatchObject({ status: "cancelled", statusMessage: `Cancelled: ${REMOVED_WHILE_WAITING}.` });
    const [row] = await owner()`SELECT status, report FROM public.sales_reports WHERE org_id = ${ivy.orgId} AND report_id = ${taskId}`;
    expect(row).toMatchObject({ status: "cancelled", report: null });
    // And once removed, she can't answer at all: refused before any handler.
    const late = await exports.default.fetch(
      mcpRequest(nextId++, "tasks/update", { taskId, inputResponses: accept(true) }, { ...bearer(dot.token), "Mcp-Name": taskId }, WITH_TASKS),
    );
    expect(late.status).toBe(403);
  });
});
