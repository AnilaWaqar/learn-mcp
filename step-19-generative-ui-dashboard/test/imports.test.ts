import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkRow,
  consumeImportMessage,
  DEAD_LETTER_QUEUE,
  IMPORT_QUEUE,
  importStatus,
  MAX_IMPORT_ROWS,
  parseOrdersCsv,
  recordImport,
  toMessages,
  type CsvRow,
  type ImportMessage,
  type ImportStatus,
} from "../src/imports";
import worker from "../src/index";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql";
import { tenantDatabase } from "../src/tenant-db";
import { connectUser, type ConnectedUser } from "./auth";
import { envChangingMembership } from "./changing-auth-db";
import { readReply, sendConfirmed, toolCall, type JsonRpcResponse } from "./mcp";
import { hasDatabase, owner } from "./owner";

// Bulk order imports (step 12). The producer is the bulk_import_orders tool;
// the consumer is the Worker's queue() handler. Most tests here hand the
// consumer real batches made with createMessageBatch, then read back with
// getQueueResult which messages it acked or sent back for a retry, and with
// the database what it wrote.

const HEADER = "customer_email,product,quantity,order_date";

// ---------------------------------------------------------------------------
// Offline: the CSV and the rows

describe("parseOrdersCsv", () => {
  it("reads the header and one row per line, with quoted values and Windows line ends", () => {
    const parsed = parseOrdersCsv(`﻿${HEADER}\r\nsara.malik@example.com,"Desk lamp",2,2025-03-14\r\n"a@b.example","Lamp, ""large""",1,2025-01-02\r\n\r\n`);
    expect(parsed).toEqual({
      ok: true,
      rows: [
        { row: 1, columns: 4, customer_email: "sara.malik@example.com", product: "Desk lamp", quantity: "2", order_date: "2025-03-14" },
        { row: 2, columns: 4, customer_email: "a@b.example", product: 'Lamp, "large"', quantity: "1", order_date: "2025-01-02" },
      ],
    });
  });

  it("refuses a wrong header, an empty file and too many rows, saying what to do", () => {
    const wrong = parseOrdersCsv("email,product,qty,date\nx,y,1,2025-01-01");
    expect(wrong.ok).toBe(false);
    expect(!wrong.ok && wrong.message).toContain(`"${HEADER}"`);
    expect(parseOrdersCsv(`${HEADER}\n`)).toEqual({ ok: false, message: "The CSV has a header but no rows to import." });
    const tooMany = parseOrdersCsv([HEADER, ...Array.from({ length: MAX_IMPORT_ROWS + 1 }, () => "a@b.example,X,1,2025-01-01")].join("\n"));
    expect(!tooMany.ok && tooMany.message).toContain("Split it into smaller imports");
  });

  it("keeps a short or long line as a row, so the consumer can report it", () => {
    const parsed = parseOrdersCsv(`${HEADER}\na@b.example,Stapler\na@b.example,Stapler,1,2025-01-01,extra`);
    expect(parsed.ok && parsed.rows.map((row) => row.columns)).toEqual([2, 5]);
  });
});

describe("checkRow", () => {
  const row = (fields: Partial<CsvRow>): CsvRow => ({
    row: 1,
    columns: 4,
    customer_email: "sara.malik@example.com",
    product: "Desk lamp",
    quantity: "2",
    order_date: "2025-03-14",
    ...fields,
  });
  const TODAY = "2026-12-04";

  it("accepts a good row", () => {
    expect(checkRow(row({}), TODAY)).toEqual({ ok: true, email: "sara.malik@example.com", product: "Desk lamp", quantity: 2, date: "2025-03-14" });
  });

  it.each([
    [{ columns: 3 }, "needs 4"],
    [{ customer_email: "not-an-email" }, "isn't an email address"],
    [{ quantity: "0" }, "from 1 to 1000"],
    [{ quantity: "2.5" }, "from 1 to 1000"],
    [{ quantity: "1001" }, "from 1 to 1000"],
    [{ order_date: "14/03/2025" }, "YYYY-MM-DD"],
    [{ order_date: "2025-02-30" }, "YYYY-MM-DD"],
    [{ order_date: "2027-01-01" }, "in the future"],
    [{ product: "" }, "product name is empty"],
  ])("refuses %o with a reason the user can act on", (fields, reason) => {
    const checked = checkRow(row(fields), TODAY);
    expect(checked.ok).toBe(false);
    expect(!checked.ok && checked.reason).toContain(reason);
  });
});

describe("toMessages", () => {
  it("splits rows into messages of 50, each carrying the tenant envelope", () => {
    const envelope = { orgId: "org-a", userId: "user-a", requestId: "req-1" };
    const rows = Array.from({ length: 120 }, (_, i): CsvRow => ({ row: i + 1, columns: 4, customer_email: "", product: "", quantity: "", order_date: "" }));
    const messages = toMessages(envelope, "11111111-1111-4111-8111-111111111111", rows);
    expect(messages.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    expect(messages.every((m) => m.envelope === envelope)).toBe(true);
    // Far below the 128 KB message limit, even with long values.
    expect(new TextEncoder().encode(JSON.stringify(messages[0])).length).toBeLessThan(128_000);
  });
});

// ---------------------------------------------------------------------------
// With the database: the consumer, called with real queue batches

let ivy: ConnectedUser; // an admin; her company has the demo data
let zed: ConnectedUser; // an admin of another company, also with the demo data
const extraMembers: { userId: string; orgId: string }[] = [];

beforeAll(async () => {
  if (!hasDatabase) return;
  ivy = await connectUser("Import Ivy");
  zed = await connectUser("Import Zed");
  await owner().begin(async (tx) => {
    for (const company of [ivy, zed]) {
      for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [company.orgId, DEMO_ORG]);
    }
  });
});

afterAll(async () => {
  if (!hasDatabase) return;
  // The local queue consumer may still be writing this company's rows (an
  // import sent through /mcp) while this cleans up, and Postgres can pick the
  // cleanup as a deadlock victim. That is a race in the test, not a bug, so a
  // deadlock (40P01) is simply tried again.
  for (let attempt = 1; ; attempt++) {
    try {
      await owner().begin(async (tx) => {
        for (const company of [ivy, zed]) {
          for (const table of ["imports", "order_items", "orders", "customers", "products", "categories", "company_settings"]) {
            await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [company.orgId]);
          }
        }
      });
      break;
    } catch (error) {
      if ((error as { code?: string }).code !== "40P01" || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_000 * attempt));
    }
  }
  for (const member of extraMembers) {
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(member.userId, member.orgId).run();
  }
});

const shared = { tier: "shared" as const, databaseBinding: "HYPERDRIVE" };
const runFor = (orgId: string) => tenantDatabase(env, { orgId, ...shared });

// Records an import for `who` in `orgId`, the way bulk_import_orders does,
// and returns the queue messages for its rows (one per `split` rows).
async function startImport(who: ConnectedUser, orgId: string, csvRows: string[], split = 50): Promise<{ importId: string; messages: ImportMessage[] }> {
  const parsed = parseOrdersCsv([HEADER, ...csvRows].join("\n"));
  if (!parsed.ok) throw new Error(parsed.message);
  const importId = crypto.randomUUID();
  const envelope = { orgId, userId: who.userId, requestId: crypto.randomUUID() };
  await runFor(orgId)((tx) => recordImport(tx, orgId, envelope, importId, parsed.rows.length));
  const messages: ImportMessage[] = [];
  for (let start = 0; start < parsed.rows.length; start += split) {
    messages.push({ envelope, importId, rows: parsed.rows.slice(start, start + split) });
  }
  return { importId, messages };
}

// Hands messages to the Worker's queue() handler as one real batch, and
// returns which were acked and which retried.
async function deliver(queue: string, bodies: unknown[], attempts = 1) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body) => ({ id: crypto.randomUUID(), timestamp: new Date(), attempts, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch as MessageBatch<unknown>, env);
  const result = await getQueueResult(batch, ctx);
  return { ids: batch.messages.map((m) => m.id), ...result };
}

async function statusOf(who: ConnectedUser, orgId: string, importId: string): Promise<ImportStatus> {
  const status = await runFor(orgId)((tx) => importStatus(tx, orgId, who.userId, importId));
  if (!status) throw new Error("import not found");
  return status;
}

async function ordersOn(orgId: string, date: string): Promise<number> {
  const [row] = await owner()`SELECT count(*)::int AS n FROM public.orders WHERE org_id = ${orgId} AND order_date = ${date}::date`;
  return Number(row?.n);
}

// Adds another person to a company, as an admin by default.
async function addMember(user: ConnectedUser, orgId: string, role: "admin" | "member" = "admin"): Promise<void> {
  await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, ?4, ?5)`)
    .bind(crypto.randomUUID(), orgId, user.userId, role, new Date().toISOString())
    .run();
  extraMembers.push({ userId: user.userId, orgId });
}

// Each tenantDatabase call opens a new connection. In the tests there's no
// Hyperdrive pool in front of Neon, so each one costs a full TCP + TLS +
// Postgres login (about 2.5 s from here), and a test with three deliveries
// opens about fifteen. In production Hyperdrive keeps the connections warm.
// So these get more than the 30 s default.
describe.skipIf(!hasDatabase)("the import consumer", { timeout: 90_000 }, () => {
  it("writes good rows as orders on their own dates, fails bad rows with reasons, and finishes", async () => {
    const date = "2024-02-03";
    const { importId, messages } = await startImport(ivy, ivy.orgId, [
      `sara.malik@example.com,Desk lamp,2,${date}`,
      `chen.wei@example.com,stapler,3,${date}`,
      `sara.malik@example.com,Flux capacitor,1,${date}`,
      `sara.malik@example.com,Desk lamp,2,03/02/2024`,
    ]);
    const result = await deliver(IMPORT_QUEUE, messages);
    expect(result.explicitAcks).toEqual(result.ids);
    expect(result.retryMessages).toEqual([]);

    const status = await statusOf(ivy, ivy.orgId, importId);
    expect(status).toMatchObject({ status: "finished", finished: true, total_rows: 4, done: 2, failed: 2, pending: 0 });
    expect(status.failures).toEqual([
      { row: 3, reason: expect.stringContaining('No product named "Flux capacitor"') },
      { row: 4, reason: expect.stringContaining("YYYY-MM-DD") },
    ]);
    expect(await ordersOn(ivy.orgId, date)).toBe(2);
  });

  it("never creates a duplicate order when the same message arrives twice, even at the same moment", async () => {
    const date = "2024-02-04";
    const { importId, messages } = await startImport(ivy, ivy.orgId, [`sara.malik@example.com,Desk lamp,1,${date}`, `chen.wei@example.com,Stapler,1,${date}`]);
    // At-least-once delivery: the same message, twice at once, then again.
    await Promise.all([deliver(IMPORT_QUEUE, messages), deliver(IMPORT_QUEUE, messages)]);
    await deliver(IMPORT_QUEUE, messages);
    expect(await ordersOn(ivy.orgId, date)).toBe(2);
    expect(await statusOf(ivy, ivy.orgId, importId)).toMatchObject({ done: 2, failed: 0, finished: true });
  });

  it("refuses the remaining batches when the person who started it is removed mid-import", async () => {
    const remy = await connectUser("Import Remy");
    await addMember(remy, ivy.orgId);
    const date = "2024-02-05";
    const { importId, messages } = await startImport(remy, ivy.orgId, [`sara.malik@example.com,Desk lamp,1,${date}`, `chen.wei@example.com,Stapler,1,${date}`], 1);
    await deliver(IMPORT_QUEUE, [messages[0]]);
    expect(await ordersOn(ivy.orgId, date)).toBe(1);

    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(remy.userId, ivy.orgId).run();
    const result = await deliver(IMPORT_QUEUE, [messages[1]]);
    expect(result.explicitAcks).toEqual(result.ids); // refused, not retried

    expect(await ordersOn(ivy.orgId, date)).toBe(1);
    const status = await statusOf(remy, ivy.orgId, importId);
    expect(status).toMatchObject({ status: "refused", finished: true, done: 1, failed: 1 });
    expect(status.refused_reason).toContain("no longer a member");
    expect(status.failures[0]).toEqual({ row: 2, reason: expect.stringContaining("Not imported: the import was stopped") });
  });

  it("refuses the remaining batches when the person is demoted to member mid-import", async () => {
    const dana = await connectUser("Import Dana");
    await addMember(dana, ivy.orgId);
    const date = "2024-02-06";
    const { importId, messages } = await startImport(dana, ivy.orgId, [`sara.malik@example.com,Desk lamp,1,${date}`, `chen.wei@example.com,Stapler,1,${date}`], 1);
    await deliver(IMPORT_QUEUE, [messages[0]]);

    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(dana.userId, ivy.orgId).run();
    await deliver(IMPORT_QUEUE, [messages[1]]);

    expect(await ordersOn(ivy.orgId, date)).toBe(1);
    const status = await statusOf(dana, ivy.orgId, importId);
    expect(status).toMatchObject({ status: "refused", done: 1, failed: 1 });
    expect(status.refused_reason).toContain("no longer a company admin");
  });

  // Step 16: the check runs before EACH row, not once per message, so a
  // removal or demotion in the middle of one message stops the very next row.
  // The env below removes or demotes the person right before the second
  // membership lookup (the one before row 2), exactly mid-message.
  const midMessage = (who: ConnectedUser, sql: string) =>
    envChangingMembership(
      (lookup) => lookup === 2,
      () => env.AUTH_DB.prepare(sql).bind(who.userId, ivy.orgId).run(),
    );
  const fakeMessage = (body: unknown, calls: string[]) => ({ body, attempts: 1, ack: () => calls.push("ack"), retry: () => calls.push("retry") });

  it("stops at the next row when the person is removed in the middle of one message", async () => {
    const rita = await connectUser("Import Rita");
    await addMember(rita, ivy.orgId);
    const date = "2024-02-10";
    const { importId, messages } = await startImport(rita, ivy.orgId, [
      `sara.malik@example.com,Desk lamp,1,${date}`,
      `chen.wei@example.com,Stapler,1,${date}`,
      `sara.malik@example.com,Stapler,1,${date}`,
    ]);
    expect(messages).toHaveLength(1); // all three rows in ONE message
    const calls: string[] = [];
    const outcome = await consumeImportMessage(
      fakeMessage(messages[0], calls),
      midMessage(rita, `DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`),
    );
    expect(outcome).toBe("refused");
    expect(calls).toEqual(["ack"]);
    expect(await ordersOn(ivy.orgId, date)).toBe(1); // row 1 only, written while she was a member
    const status = await statusOf(rita, ivy.orgId, importId);
    expect(status).toMatchObject({ status: "refused", finished: true, done: 1, failed: 2 });
    expect(status.refused_reason).toContain("no longer a member");
  });

  it("stops at the next row when the person is demoted in the middle of one message", async () => {
    const dev = await connectUser("Import Dev");
    await addMember(dev, ivy.orgId);
    const date = "2024-02-11";
    const { importId, messages } = await startImport(dev, ivy.orgId, [
      `sara.malik@example.com,Desk lamp,1,${date}`,
      `chen.wei@example.com,Stapler,1,${date}`,
    ]);
    const calls: string[] = [];
    const outcome = await consumeImportMessage(
      fakeMessage(messages[0], calls),
      midMessage(dev, `UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1 AND "organizationId" = ?2`),
    );
    expect(outcome).toBe("refused");
    expect(await ordersOn(ivy.orgId, date)).toBe(1);
    const status = await statusOf(dev, ivy.orgId, importId);
    expect(status).toMatchObject({ status: "refused", done: 1, failed: 1 });
    expect(status.refused_reason).toContain("no longer a company admin");
  });

  it("can't write into another company: a message naming one company never reaches another company's import", async () => {
    const date = "2024-02-07";
    const { importId, messages } = await startImport(zed, zed.orgId, [`sara.malik@example.com,Desk lamp,1,${date}`]);
    // A forged envelope: Ivy's company and Ivy, but Zed's import id.
    const forged = { ...messages[0]!, envelope: { ...messages[0]!.envelope, orgId: ivy.orgId, userId: ivy.userId } };
    // And Zed's company with someone else's user id.
    const otherUser = { ...messages[0]!, envelope: { ...messages[0]!.envelope, userId: ivy.userId } };
    const result = await deliver(IMPORT_QUEUE, [forged, otherUser]);
    expect(result.explicitAcks).toEqual(result.ids); // dropped, not retried
    expect(await ordersOn(ivy.orgId, date)).toBe(0);
    expect(await ordersOn(zed.orgId, date)).toBe(0);
    expect(await statusOf(zed, zed.orgId, importId)).toMatchObject({ status: "queued", done: 0, failed: 0 });
    // Ivy can't read Zed's import, even with its id.
    expect(await runFor(ivy.orgId)((tx) => importStatus(tx, ivy.orgId, ivy.userId, importId))).toBeNull();
  });

  it("acks a message of the wrong shape (retrying can't fix it) and writes nothing", async () => {
    const result = await deliver(IMPORT_QUEUE, [{ hello: "world" }, { envelope: {}, importId: "not-a-uuid", rows: [] }]);
    expect(result.explicitAcks).toEqual(result.ids);
    expect(result.retryMessages).toEqual([]);
  });

  it("retries only the message whose database is unreachable", async () => {
    // A company whose catalog row points at a database binding this Worker
    // doesn't have: like the database being unreachable.
    const lost = await connectUser("Import Lost");
    await env.AUTH_DB.prepare(`INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?1, 'dedicated', 'HYPERDRIVE_DEDICATED_9')`).bind(lost.orgId).run();
    try {
      const good = await startImport(ivy, ivy.orgId, ["sara.malik@example.com,Desk lamp,1,2024-02-08"]);
      const unreachable: ImportMessage = {
        envelope: { orgId: lost.orgId, userId: lost.userId, requestId: "r" },
        importId: crypto.randomUUID(),
        rows: good.messages[0]!.rows,
      };
      const result = await deliver(IMPORT_QUEUE, [good.messages[0], unreachable]);
      expect(result.explicitAcks).toEqual([result.ids[0]]);
      // (The test harness records which message was retried, not its delay.)
      expect(result.retryMessages.map((m) => m.msgId)).toEqual([result.ids[1]]);
      // The delay, checked on the consumer itself with a stand-in message.
      const calls: string[] = [];
      const outcome = await consumeImportMessage(
        { body: unreachable, attempts: 2, ack: () => calls.push("ack"), retry: (options) => calls.push(`retry ${options?.delaySeconds}s`) },
        env,
      );
      expect(outcome).toBe("retry");
      expect(calls).toEqual(["retry 30s"]);
    } finally {
      await env.AUTH_DB.prepare(`DELETE FROM "tenants" WHERE "org_id" = ?1`).bind(lost.orgId).run();
    }
  });

  it("the dead-letter consumer fails the rows that ran out of retries, keeps the ones already written, and finishes the import", async () => {
    const date = "2024-02-09";
    const { importId, messages } = await startImport(ivy, ivy.orgId, [`sara.malik@example.com,Desk lamp,1,${date}`, `chen.wei@example.com,Stapler,1,${date}`]);
    // Row 1 was written; then the message kept failing and was moved aside.
    await deliver(IMPORT_QUEUE, [{ ...messages[0]!, rows: messages[0]!.rows.slice(0, 1) }]);
    const result = await deliver(DEAD_LETTER_QUEUE, messages, 4);
    expect(result.explicitAcks).toEqual(result.ids);

    expect(await ordersOn(ivy.orgId, date)).toBe(1);
    const status = await statusOf(ivy, ivy.orgId, importId);
    expect(status).toMatchObject({ status: "finished", finished: true, done: 1, failed: 1 });
    expect(status.failures).toEqual([{ row: 2, reason: expect.stringContaining("after 4 tries") }]);
  });
});

// ---------------------------------------------------------------------------
// Through /mcp, signed in, with the local queue delivering to the consumer

let nextId = 31000;
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}
function errorText(reply: JsonRpcResponse): string {
  expect(reply.result?.isError).toBe(true);
  return (reply.result?.content as { text: string }[])[0]!.text;
}

describe.skipIf(!hasDatabase)("bulk_import_orders and get_import_status, through /mcp", { timeout: 90_000 }, () => {
  it("start an import at once and report it finished, with the failed rows, once the queue has run", async () => {
    const date = "2024-03-01";
    const csv = [HEADER, `sara.malik@example.com,Desk lamp,2,${date}`, `chen.wei@example.com,Stapler,1,${date}`, `nobody@example.com,Stapler,1,${date}`].join("\n");
    const started = await sendConfirmed((args) => call(ivy, "bulk_import_orders", args), { csv });
    expect(started.result?.isError).toBeUndefined();
    const { import_id, status, total_rows, batches } = started.result?.structuredContent as { import_id: string; status: string; total_rows: number; batches: number };
    expect({ status, total_rows, batches }).toEqual({ status: "queued", total_rows: 3, batches: 1 });

    // The local queue delivers the batch to this same Worker's queue() after
    // max_batch_timeout (5 seconds). Ask until it's done, like the model would.
    let report: ImportStatus | undefined;
    for (let i = 0; i < 30 && !report?.finished; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      report = (await call(ivy, "get_import_status", { import_id })).result?.structuredContent as ImportStatus;
    }
    expect(report).toMatchObject({ status: "finished", finished: true, done: 2, failed: 1 });
    expect(report?.failures).toEqual([{ row: 3, reason: expect.stringContaining("No customer with the email nobody@example.com") }]);
    expect(await ordersOn(ivy.orgId, date)).toBe(2);
  }, 60_000);

  it("refuse a member with a clear 403, and a bad header with what to fix", async () => {
    // Mo signs up as the admin of his own company, then is made a member of
    // it: the role is read from the database on every call.
    const mo = await connectUser("Import Mo");
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(mo.userId, mo.orgId).run();
    expect(errorText(await call(mo, "bulk_import_orders", { csv: `${HEADER}\nsara.malik@example.com,Stapler,1,2024-01-01` }))).toContain(
      "Forbidden (403): only company admins can import orders",
    );
    expect(errorText(await call(ivy, "bulk_import_orders", { csv: "email,item\nx,y" }))).toContain(`"${HEADER}"`);
  });

  it("show only imports you started yourself", async () => {
    const started = await sendConfirmed((args) => call(ivy, "bulk_import_orders", args), { csv: `${HEADER}\nsara.malik@example.com,Stapler,1,2024-03-02` });
    const { import_id } = started.result?.structuredContent as { import_id: string };
    expect(errorText(await call(zed, "get_import_status", { import_id }))).toContain("No import");
    expect(errorText(await call(ivy, "get_import_status", { import_id: crypto.randomUUID() }))).toContain("No import");
  });

  // Step 16: an import adds orders that can't be removed, so it's confirmed,
  // and importing is not idempotent, so one confirmation imports ONCE.
  it("start nothing until confirmed, and import only once when the same confirmation is sent again", async () => {
    const csv = `${HEADER}\nsara.malik@example.com,Stapler,1,2024-03-03\nchen.wei@example.com,Stapler,2,2024-03-03`;
    const countImports = async () => {
      const [row] = await owner()`SELECT count(*)::int AS n FROM public.imports WHERE org_id = ${ivy.orgId}`;
      return row!.n as number;
    };
    const before = await countImports();
    const asked = await call(ivy, "bulk_import_orders", { csv });
    expect(asked.result?.isError).toBe(true);
    expect(errorText(asked)).toContain("Import 2 past order(s)");
    expect(errorText(asked)).toContain("number of rows (2)");
    const token = (asked.result?.structuredContent as { confirmation_token: string }).confirmation_token;
    expect(await countImports()).toBe(before);

    const started = await call(ivy, "bulk_import_orders", { csv, confirmation_token: token });
    expect(started.result?.isError, JSON.stringify(started.result)).toBeUndefined();
    const { import_id } = started.result?.structuredContent as { import_id: string };
    const replayed = await call(ivy, "bulk_import_orders", { csv, confirmation_token: token });
    expect(errorText(replayed)).toContain(`already used: it started import ${import_id}`);
    expect(await countImports()).toBe(before + 1);
    // The same token can't import a different file either.
    const changed = await call(ivy, "bulk_import_orders", { csv: `${csv}\nchen.wei@example.com,Stapler,3,2024-03-03`, confirmation_token: token });
    expect(errorText(changed)).toContain("different action or different arguments");
  });
});
