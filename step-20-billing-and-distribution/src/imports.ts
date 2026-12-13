// Bulk order imports (step 12): the CSV, the queue message, the database work
// and the two queue consumers. The tools (src/import-tools.ts) are the
// producer; index.ts hands every queue batch to handleQueueBatch below.
//
// How one import flows:
//   1. bulk_import_orders checks the CSV, records an imports row, splits the
//      rows into messages of 50 and sends them to the order-imports queue.
//   2. Cloudflare calls the Worker's queue() handler with batches of those
//      messages, later, in the background.
//   3. For each message the consumer re-checks that the person who started the
//      import is STILL an admin of that company, then writes each row as an
//      order and records the result in import_rows.
//   4. A message that keeps failing goes to the dead-letter queue, whose
//      consumer marks its rows failed so the import still finishes.
import * as z from "zod";
import type { Tx } from "./db";
import { safeErrorFields } from "./errors";
import { announceEvents } from "./event-delivery";
import { findCompanyTier, findMembership, type Membership } from "./membership";
import { RESOURCES } from "./resource-names";
import { createOrder, OrderRejected } from "./sales";
import { PlanIdSchema, type PlanId } from "./plans";
import { planNoLongerAllows } from "./plan-meter";
import type { TenantEnvelope } from "./tenant";
import { tenantDatabase, type TenantRunner } from "./tenant-db";

// ---------------------------------------------------------------------------
// Limits and names

// The CSV travels inside the tool call, through the model's context, so it
// stays small. (A file-upload version would lift these: see NOTES.md.)
export const MAX_CSV_CHARS = 64_000;
export const MAX_IMPORT_ROWS = 500;
// Rows per queue message. 50 rows of at most 64 KB of CSV in all keeps every
// message far below the 128 KB message limit.
export const ROWS_PER_MESSAGE = 50;
// The header, in this order. One row is one order with one line.
export const CSV_COLUMNS = ["customer_email", "product", "quantity", "order_date"] as const;

export const IMPORT_QUEUE = RESOURCES.importQueue;
export const DEAD_LETTER_QUEUE = RESOURCES.importDeadLetterQueue;

// How long to wait before a message whose database work failed is tried again.
const RETRY_DELAY_SECONDS = 30;

// ---------------------------------------------------------------------------
// The CSV

export interface CsvRow {
  row: number; // 1 = the first data row, after the header
  columns: number; // how many values the line had (4 is right)
  customer_email: string;
  product: string;
  quantity: string;
  order_date: string;
}

export type ParsedCsv = { ok: true; rows: CsvRow[] } | { ok: false; message: string };

// Splits CSV text into lines of values. Handles quoted values ("Desk lamp,
// large"), doubled quotes inside them ("") and \r\n line ends: enough for a
// spreadsheet's "Save as CSV", without a library.
function splitCsv(text: string): string[][] {
  const lines: string[][] = [];
  let line: string[] = [];
  let value = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        value += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        value += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      line.push(value);
      value = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      line.push(value);
      lines.push(line);
      line = [];
      value = "";
    } else {
      value += char;
    }
  }
  line.push(value);
  lines.push(line);
  // Blank lines (often one at the end of the file) aren't rows.
  return lines.filter((values) => values.some((v) => v.trim() !== ""));
}

// Checks the header and the size, and turns each line into a row. It does NOT
// judge the rows' contents: the consumer does, row by row, so one bad row is
// reported as failed instead of stopping the whole import.
export function parseOrdersCsv(csv: string): ParsedCsv {
  if (csv.length > MAX_CSV_CHARS) {
    return { ok: false, message: `The CSV is ${csv.length} characters; the limit is ${MAX_CSV_CHARS}. Split it into smaller imports.` };
  }
  const [header, ...lines] = splitCsv(csv.replace(/^﻿/, ""));
  const expected = CSV_COLUMNS.join(",");
  const got = (header ?? []).map((name) => name.trim().toLowerCase()).join(",");
  if (got !== expected) {
    return {
      ok: false,
      message: `The first line must be the header "${expected}" (got "${got || "nothing"}"). Put the columns in that order, one order per row.`,
    };
  }
  if (lines.length === 0) return { ok: false, message: "The CSV has a header but no rows to import." };
  if (lines.length > MAX_IMPORT_ROWS) {
    return { ok: false, message: `The CSV has ${lines.length} rows; one import takes at most ${MAX_IMPORT_ROWS}. Split it into smaller imports.` };
  }
  return {
    ok: true,
    rows: lines.map((values, index) => ({
      row: index + 1,
      columns: values.length,
      customer_email: (values[0] ?? "").trim(),
      product: (values[1] ?? "").trim(),
      quantity: (values[2] ?? "").trim(),
      order_date: (values[3] ?? "").trim(),
    })),
  };
}

// Splits the rows into the queue's messages, ROWS_PER_MESSAGE at a time.
export function toMessages(envelope: TenantEnvelope, importId: string, rows: CsvRow[], plan?: PlanId): ImportMessage[] {
  const messages: ImportMessage[] = [];
  for (let start = 0; start < rows.length; start += ROWS_PER_MESSAGE) {
    messages.push({ envelope, importId, rows: rows.slice(start, start + ROWS_PER_MESSAGE), ...(plan ? { plan } : {}) });
  }
  return messages;
}

// ---------------------------------------------------------------------------
// The queue message: one schema for the producer's type and the consumer's check

const text = z.string().max(MAX_CSV_CHARS);

export const ImportMessage = z.strictObject({
  // The step 7 tenant envelope, from the verified token of whoever started
  // the import. Never from the CSV.
  envelope: z.strictObject({ orgId: z.string().min(1).max(100), userId: z.string().min(1).max(100), requestId: z.string().min(1).max(100) }),
  importId: z.uuid(),
  rows: z
    .array(
      z.strictObject({
        row: z.number().int().min(1).max(MAX_IMPORT_ROWS),
        columns: z.number().int().min(0),
        customer_email: text,
        product: text,
        quantity: text,
        order_date: text,
      }),
    )
    .min(1)
    .max(ROWS_PER_MESSAGE),
  // Step 20: the company's plan when the import was started. The consumer
  // stops the import if the company has since moved to a lower plan.
  plan: PlanIdSchema.optional(),
});
export type ImportMessage = z.infer<typeof ImportMessage>;

// ---------------------------------------------------------------------------
// One row's contents, judged by the consumer

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// Returns the row ready to write, or the reason it can't be, in words the
// user can act on.
export function checkRow(row: CsvRow, today: string): { ok: true; email: string; product: string; quantity: number; date: string } | { ok: false; reason: string } {
  if (row.columns !== CSV_COLUMNS.length) {
    return { ok: false, reason: `The row has ${row.columns} values; it needs ${CSV_COLUMNS.length} (${CSV_COLUMNS.join(", ")}).` };
  }
  if (!z.email().safeParse(row.customer_email).success || row.customer_email.length > 254) {
    return { ok: false, reason: `"${clip(row.customer_email)}" isn't an email address.` };
  }
  if (row.product === "" || row.product.length > 120) return { ok: false, reason: "The product name is empty or longer than 120 characters." };
  const quantity = Number(row.quantity);
  if (!/^\d+$/.test(row.quantity) || !Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
    return { ok: false, reason: `The quantity "${clip(row.quantity)}" must be a whole number from 1 to 1000.` };
  }
  const date = new Date(`${row.order_date}T00:00:00Z`);
  if (!ISO_DATE.test(row.order_date) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== row.order_date) {
    return { ok: false, reason: `The order date "${clip(row.order_date)}" must be a real date written YYYY-MM-DD.` };
  }
  if (row.order_date > today) return { ok: false, reason: `The order date ${row.order_date} is in the future; imported orders are past orders.` };
  return { ok: true, email: row.customer_email, product: row.product, quantity, date: row.order_date };
}

// A value quoted back in a reason, cut short so a reason stays small.
function clip(value: string): string {
  return value.length > 40 ? `${value.slice(0, 40)}…` : value;
}

// ---------------------------------------------------------------------------
// The database work. Every function takes a Tx from the tenant router, so
// row-level security keeps it to one company.

export interface ImportRecord {
  status: "queued" | "running" | "finished" | "refused";
  userId: string;
  totalRows: number;
  refusedReason: string | null;
}

export async function recordImport(tx: Tx, orgId: string, envelope: TenantEnvelope, importId: string, totalRows: number): Promise<void> {
  await tx`
    INSERT INTO public.imports (org_id, import_id, user_id, request_id, total_rows)
    VALUES (${orgId}, ${importId}, ${envelope.userId}, ${envelope.requestId}, ${totalRows})`;
}

export async function findImport(tx: Tx, orgId: string, importId: string): Promise<ImportRecord | null> {
  const [row] = await tx<{ status: ImportRecord["status"]; user_id: string; total_rows: number; refused_reason: string | null }[]>`
    SELECT status, user_id, total_rows, refused_reason
    FROM public.imports
    WHERE org_id = ${orgId} AND import_id = ${importId}`;
  return row ? { status: row.status, userId: row.user_id, totalRows: row.total_rows, refusedReason: row.refused_reason } : null;
}

// Marks the given rows failed, skipping any that already have a result (so a
// redelivered message, or a row written before a crash, keeps its result).
export async function failRows(tx: Tx, orgId: string, importId: string, rows: number[], reason: string): Promise<void> {
  if (rows.length === 0) return;
  await tx`
    INSERT INTO public.import_rows (org_id, import_id, row_number, status, reason)
    SELECT ${orgId}, ${importId}, n, 'failed', ${reason}
    FROM unnest(${rows}::int[]) AS n
    ON CONFLICT (org_id, import_id, row_number) DO NOTHING`;
}

// Stops the rest of an import. Rows already written stay written; the rows
// still to come are marked failed with the reason when their message arrives.
export async function refuseImport(tx: Tx, orgId: string, importId: string, reason: string): Promise<void> {
  await tx`
    UPDATE public.imports
    SET status = 'refused', refused_reason = ${reason}, finished_at = now()
    WHERE org_id = ${orgId} AND import_id = ${importId} AND status IN ('queued', 'running')`;
}

// Marks the import finished once every row has a result.
export async function finishIfComplete(tx: Tx, orgId: string, importId: string): Promise<void> {
  await tx`
    UPDATE public.imports AS i
    SET status = 'finished', finished_at = now()
    WHERE i.org_id = ${orgId} AND i.import_id = ${importId} AND i.status IN ('queued', 'running')
      AND (SELECT count(*) FROM public.import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id) >= i.total_rows`;
}

type RowOutcome = "written" | "failed" | "already-done";

// Writes ONE row as an order, in one transaction with its import_rows row, so
// either both exist or neither does. This is what makes the consumer safe to
// run twice on the same message:
// - the advisory lock makes two deliveries of the same row (on two consumers
//   at once) take turns;
// - a row that already has a result is skipped, so its order is never
//   created twice.
// A row the database rejects for its contents (an unknown customer or
// product) is recorded as failed instead; any other error is thrown, and the
// message is retried.
export async function writeRow(run: TenantRunner, orgId: string, importId: string, row: CsvRow, today: string): Promise<RowOutcome> {
  const checked = checkRow(row, today);
  if (!checked.ok) {
    await run((tx) => failRows(tx, orgId, importId, [row.row], checked.reason));
    return "failed";
  }
  try {
    return await run(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`import:${importId}:${row.row}`}))`;
      const [done] = await tx`
        SELECT 1 FROM public.import_rows
        WHERE org_id = ${orgId} AND import_id = ${importId} AND row_number = ${row.row}`;
      if (done) return "already-done" as const;
      const order = await createOrder(tx, orgId, checked.email, [{ product: checked.product, quantity: checked.quantity }], checked.date);
      await tx`
        INSERT INTO public.import_rows (org_id, import_id, row_number, status, order_id)
        VALUES (${orgId}, ${importId}, ${row.row}, 'done', ${order.order_id})`;
      return "written" as const;
    });
  } catch (error) {
    if (!(error instanceof OrderRejected)) throw error;
    // The order's transaction rolled back, so nothing of it was written.
    await run((tx) => failRows(tx, orgId, importId, [row.row], error.message.slice(0, 300)));
    return "failed";
  }
}

// ---------------------------------------------------------------------------
// The consumers

// The smallest piece of a Message the consumers use, so the tests can pass
// real messages from createMessageBatch.
interface QueueMessage {
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

// What happened to one message, for the logs and the tests.
export type MessageOutcome = "done" | "refused" | "bad-message" | "unknown-import" | "retry";

// index.ts calls this for every batch from either queue.
export async function handleQueueBatch(batch: { queue: string; messages: readonly QueueMessage[] }, env: Env): Promise<void> {
  // One message at a time: a few rows each, and it keeps the number of Neon
  // connections small. Each message is acked or retried on its own, so one
  // failing message never sends the others back.
  // Routed by exact name (step 16): only the order-imports queue writes
  // orders. A message from any other queue is never treated as an import.
  for (const message of batch.messages) {
    if (batch.queue === DEAD_LETTER_QUEUE) await consumeDeadLetter(message, env);
    else if (batch.queue === IMPORT_QUEUE) await consumeImportMessage(message, env);
    else {
      console.error("queue: message from an unknown queue, dropped", { queue: batch.queue.slice(0, 100) });
      message.ack();
    }
  }
}

// The order-imports queue. Every path ends in ack() or retry(); nothing throws.
export async function consumeImportMessage(message: QueueMessage, env: Env, today = todayUtc()): Promise<MessageOutcome> {
  const parsed = ImportMessage.safeParse(message.body);
  if (!parsed.success) {
    // Retrying can't fix a message of the wrong shape.
    console.error("import: bad message, dropped", { issues: parsed.error.issues.length });
    message.ack();
    return "bad-message";
  }
  const { envelope, importId, rows, plan: startedOn } = parsed.data;
  const log = { requestId: envelope.requestId, importId, rows: rows.length, attempt: message.attempts };

  try {
    // Authority at run time: re-read the person's membership and role NOW,
    // never trusting the role they had when the import began. They may have
    // been removed or demoted since (AGENTS.md, Multi-tenancy).
    const membership = await findMembership(env.AUTH_DB, envelope.userId, envelope.orgId);
    const place = membership ?? (await findCompanyTier(env.AUTH_DB, envelope.orgId));
    const run = tenantDatabase(env, { orgId: envelope.orgId, ...place });

    // The import must exist in THIS company and have been started by THIS
    // person. Row-level security already hides other companies' imports; the
    // user check stops a message from writing into someone else's.
    const record = await run((tx) => findImport(tx, envelope.orgId, importId));
    if (!record || record.userId !== envelope.userId) {
      console.error("import: no such import for this company and user, dropped", log);
      message.ack();
      return "unknown-import";
    }

    // Why the person may not import right now, or null if they may.
    const refusalFor = (who: Membership | null, status: ImportRecord["status"], refusedReason: string | null) =>
      !who
        ? "the person who started it is no longer a member of the company"
        : who.role !== "admin"
          ? "the person who started it is no longer a company admin"
          : status === "refused"
            ? refusedReason
            : null;
    // Stops the import: these rows (and, through the refused status, every
    // later message) are failed with the reason, and nothing more is written.
    const stop = async (refusal: string, rowNumbers: number[]) => {
      const reason = `Not imported: the import was stopped because ${refusal}.`;
      await run(async (tx) => {
        await refuseImport(tx, envelope.orgId, importId, refusal);
        await failRows(tx, envelope.orgId, importId, rowNumbers, reason.slice(0, 300));
      });
      console.warn("import: refused at run time", { ...log, reason: refusal });
    };

    // Step 20: the plan at run time (a cancellation since the import was
    // queued stops it here, at its next message).
    const planRefusal = record.status === "refused" ? null : await planNoLongerAllows(env, envelope.orgId, startedOn);
    const first = refusalFor(membership, record.status, record.refusedReason) ?? planRefusal;
    if (first) {
      await stop(first, rows.map((row) => row.row));
      message.ack();
      return "refused";
    }

    await run((tx) => tx`
      UPDATE public.imports SET status = 'running'
      WHERE org_id = ${envelope.orgId} AND import_id = ${importId} AND status = 'queued'`);
    let written = 0;
    for (const [index, row] of rows.entries()) {
      // Authority right before EACH row (step 16): every row is an order
      // written for this person, and they may be removed or demoted while
      // the message runs. One D1 read per row; the rows already written
      // stay, because the person had the right when each was written.
      if (index > 0) {
        const now = await findMembership(env.AUTH_DB, envelope.userId, envelope.orgId);
        const refusal = refusalFor(now, "running", null);
        if (refusal) {
          await stop(refusal, rows.slice(index).map((later) => later.row));
          if (written > 0) await announceEvents(env.EVENTS, envelope);
          message.ack();
          return "refused";
        }
      }
      if ((await writeRow(run, envelope.orgId, importId, row, today)) === "written") written++;
    }
    await run((tx) => finishIfComplete(tx, envelope.orgId, importId));
    // Each written row committed an order and its events (step 15): one
    // announcement covers them all.
    if (written > 0) await announceEvents(env.EVENTS, envelope);
    message.ack();
    return "done";
  } catch (error) {
    // The database or D1 failed (unreachable, a timeout). Try this message
    // again later; rows it already wrote are skipped next time. After
    // max_retries it goes to the dead-letter queue.
    console.error("import: will retry", { ...log, ...safeErrorFields(error) });
    message.retry({ delaySeconds: RETRY_DELAY_SECONDS });
    return "retry";
  }
}

// The dead-letter queue: messages that failed every try. Their rows that
// have no result yet are marked failed, so the import finishes instead of
// waiting forever. Nothing is written as an order here.
export async function consumeDeadLetter(message: QueueMessage, env: Env): Promise<MessageOutcome> {
  const parsed = ImportMessage.safeParse(message.body);
  if (!parsed.success) {
    console.error("import dlq: bad message, dropped", { issues: parsed.error.issues.length });
    message.ack();
    return "bad-message";
  }
  const { envelope, importId, rows } = parsed.data;
  try {
    const place = await findCompanyTier(env.AUTH_DB, envelope.orgId);
    const run = tenantDatabase(env, { orgId: envelope.orgId, ...place });
    const found = await run(async (tx) => {
      const record = await findImport(tx, envelope.orgId, importId);
      if (!record || record.userId !== envelope.userId) return false;
      await failRows(
        tx,
        envelope.orgId,
        importId,
        rows.map((row) => row.row),
        "Couldn't be written after 4 tries because the database kept failing. Nothing was saved for this row; import it again.",
      );
      await finishIfComplete(tx, envelope.orgId, importId);
      return true;
    });
    if (!found) console.error("import dlq: no such import for this company and user, dropped", { importId });
    message.ack();
    return found ? "done" : "unknown-import";
  } catch (error) {
    console.error("import dlq: will retry", { importId, ...safeErrorFields(error) });
    message.retry({ delaySeconds: 60 });
    return "retry";
  }
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// get_import_status

export const FAILURES_SHOWN = 10;

export interface ImportStatus {
  import_id: string;
  status: ImportRecord["status"];
  finished: boolean;
  total_rows: number;
  done: number;
  failed: number;
  pending: number;
  refused_reason: string | null;
  failures: { row: number; reason: string }[];
  failure_reasons: { reason: string; rows: number }[];
}

// One import's progress, only if the caller started it (and, through
// row-level security, only in their own company).
export async function importStatus(tx: Tx, orgId: string, userId: string, importId: string): Promise<ImportStatus | null> {
  const [record] = await tx<{ status: ImportRecord["status"]; total_rows: number; refused_reason: string | null }[]>`
    SELECT status, total_rows, refused_reason
    FROM public.imports
    WHERE org_id = ${orgId} AND import_id = ${importId} AND user_id = ${userId}`;
  if (!record) return null;
  const [counts] = await tx<{ done: number; failed: number }[]>`
    SELECT count(*) FILTER (WHERE status = 'done')::int AS done,
           count(*) FILTER (WHERE status = 'failed')::int AS failed
    FROM public.import_rows
    WHERE org_id = ${orgId} AND import_id = ${importId}`;
  const failures = await tx<{ row: number; reason: string }[]>`
    SELECT row_number AS row, reason
    FROM public.import_rows
    WHERE org_id = ${orgId} AND import_id = ${importId} AND status = 'failed'
    ORDER BY row_number
    LIMIT ${FAILURES_SHOWN}`;
  // The same reason for many rows is counted once. Reasons that quote the
  // row's own value differ slightly, so they're grouped by their first words.
  const reasons = await tx<{ reason: string; rows: number }[]>`
    SELECT left(reason, 60) AS reason, count(*)::int AS rows
    FROM public.import_rows
    WHERE org_id = ${orgId} AND import_id = ${importId} AND status = 'failed'
    GROUP BY left(reason, 60)
    ORDER BY count(*) DESC, left(reason, 60)
    LIMIT 5`;
  const done = counts?.done ?? 0;
  const failed = counts?.failed ?? 0;
  return {
    import_id: importId,
    status: record.status,
    finished: record.status === "finished" || (record.status === "refused" && done + failed >= record.total_rows),
    total_rows: record.total_rows,
    done,
    failed,
    pending: Math.max(record.total_rows - done - failed, 0),
    refused_reason: record.refused_reason,
    failures: failures.map((f) => ({ row: f.row, reason: f.reason })),
    failure_reasons: reasons.map((r) => ({ reason: r.reason, rows: r.rows })),
  };
}
