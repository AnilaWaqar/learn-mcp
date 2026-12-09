import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { connect, type Sql } from "./db";
import { safeErrorFields } from "./errors";
import { findCompanyTier } from "./membership";
import { errorTypeOf, exceptionType, logToolCall, span } from "./observability";
import { RESOURCES } from "./resource-names";
import type { TenantContext } from "./tenant";
import { forTenant, hyperdriveFor } from "./tenant-db";

// The audit log of tool calls (step 16, SECURITY.md R6).
//
// Every tool call produces one record: company, user, app, tool, time,
// outcome and how long it took. Never the arguments or the result, which can
// hold personal data and free text (db/migrations/0017_audit_log.sql says
// why).
//
// The record goes two places:
//  1. A structured log line (event "tool_call", src/observability.ts, step
//     17), at once, for Workers Logs. It adds the error type, which the
//     audit table doesn't keep.
//  2. The audit queue. Its consumer (below) writes the records into the
//     company's own audit_log table in Neon, under row-level security. Going
//     through a queue keeps the tool call fast: no extra database round trip,
//     and a database that is down delays the audit write instead of failing
//     the tool. If even the queue send fails, the log line still has it.

export const AUDIT_QUEUE = RESOURCES.auditQueue;
export const AUDIT_DEAD_LETTER_QUEUE = RESOURCES.auditDeadLetterQueue;

export const AUDIT_OUTCOMES = ["ok", "error", "needs_confirmation", "rate_limited", "task_started", "exception"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

export const AuditRecord = z.strictObject({
  auditId: z.uuid(),
  orgId: z.string().min(1).max(100),
  userId: z.string().min(1).max(100),
  clientId: z.string().max(200).nullable(),
  requestId: z.string().min(1).max(100),
  tool: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  outcome: z.enum(AUDIT_OUTCOMES),
  durationMs: z.number().int().min(0).max(3_600_000),
  at: z.iso.datetime(),
});
export type AuditRecord = z.infer<typeof AuditRecord>;

// How a tool call ended, from its result alone (never its content).
export function outcomeOf(result: unknown): AuditOutcome {
  if (!result || typeof result !== "object") return "ok";
  const r = result as { resultType?: unknown; isError?: unknown; structuredContent?: unknown; content?: unknown };
  if (r.resultType === "input_required") return "needs_confirmation";
  if (r.resultType === "task") return "task_started";
  if (r.isError === true) {
    const structured = r.structuredContent as { confirmation_required?: unknown } | undefined;
    if (structured?.confirmation_required === true) return "needs_confirmation";
    const first = Array.isArray(r.content) ? (r.content[0] as { text?: unknown } | undefined)?.text : undefined;
    if (typeof first === "string" && first.startsWith("Rate limit reached")) return "rate_limited";
    return "error";
  }
  return "ok";
}

// Why a call ended badly, for the log line only: the error type the tool
// tagged its result with, the exception's class name, or the outcome itself
// for a rate limit or a confirmation. null when it went fine.
export function errorTypeFor(outcome: AuditOutcome, result: unknown, error?: unknown): string | null {
  if (outcome === "exception") return exceptionType(error);
  if (outcome === "rate_limited") return "rate_limited";
  if (outcome === "needs_confirmation") return "confirmation";
  if (outcome === "error") return errorTypeOf(result) ?? "refused";
  return null;
}

export type AuditSink = (record: AuditRecord, errorType: string | null) => Promise<void>;

// The sink createServer uses: the log line, then the queue.
export function auditSink(queue: Queue<AuditRecord>): AuditSink {
  return async (record, errorType) => {
    logToolCall({
      event: "tool_call",
      tool: record.tool,
      orgId: record.orgId,
      userId: record.userId,
      clientId: record.clientId,
      requestId: record.requestId,
      outcome: record.outcome,
      errorType,
      durationMs: record.durationMs,
    });
    try {
      await span("queue.send", { queue: AUDIT_QUEUE, tool: record.tool }, () => queue.send(record));
    } catch (error) {
      // The tool already ran; the log line above keeps the record.
      console.error("audit: queue send failed", { auditId: record.auditId, ...safeErrorFields(error) });
    }
  };
}

// Wraps server.registerTool once, in createServer, like the other wrappers.
// It is installed before the rate limit, so it wraps it: a call refused by
// the limit is recorded too.
export function auditToolCalls(server: McpServer, tenant: Pick<TenantContext, "orgId" | "userId" | "clientId" | "requestId">, sink: AuditSink): void {
  const register = server.registerTool.bind(server);
  type Handler = (...args: unknown[]) => unknown;
  const wrapped = (name: string, config: unknown, handler: Handler) => {
    const audited: Handler = async (...args) => {
      const started = Date.now();
      const record = (outcome: AuditOutcome, errorType: string | null) =>
        sink({
          auditId: crypto.randomUUID(),
          orgId: tenant.orgId,
          userId: tenant.userId,
          clientId: tenant.clientId ?? null,
          requestId: tenant.requestId,
          tool: name,
          outcome,
          durationMs: Math.min(3_600_000, Math.max(0, Date.now() - started)),
          at: new Date(started).toISOString(),
        }, errorType);
      let result: unknown;
      try {
        result = await handler(...args);
      } catch (error) {
        await record("exception", errorTypeFor("exception", undefined, error));
        throw error;
      }
      const outcome = outcomeOf(result);
      await record(outcome, errorTypeFor(outcome, result));
      return result;
    };
    return register(name, config as never, audited as never);
  };
  server.registerTool = wrapped as unknown as typeof server.registerTool;
}

// ---------------------------------------------------------------------------
// The audit queue's consumer

interface AuditMessage {
  readonly body: unknown;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

// Writes a batch of records: grouped by company, each company in its own
// tenant transaction (row-level security checks every row is that company's),
// and one database connection per database, not per company. A record of the
// wrong shape is dropped (retrying can't fix it). If a company's write fails,
// only its messages are retried.
export async function consumeAuditBatch(messages: readonly AuditMessage[], env: Env): Promise<{ written: number; dropped: number; retried: number }> {
  const byOrg = new Map<string, { message: AuditMessage; record: AuditRecord }[]>();
  let dropped = 0;
  for (const message of messages) {
    const parsed = AuditRecord.safeParse(message.body);
    if (!parsed.success) {
      console.error("audit: bad message, dropped", { issues: parsed.error.issues.length });
      message.ack();
      dropped++;
      continue;
    }
    const list = byOrg.get(parsed.data.orgId) ?? [];
    list.push({ message, record: parsed.data });
    byOrg.set(parsed.data.orgId, list);
  }

  const connections = new Map<string, Sql>();
  let written = 0;
  let retried = 0;
  for (const [orgId, items] of byOrg) {
    try {
      const place = await findCompanyTier(env.AUTH_DB, orgId);
      const hyperdrive = hyperdriveFor(env, place);
      let sql = connections.get(place.databaseBinding);
      if (!sql) {
        sql = connect(hyperdrive);
        connections.set(place.databaseBinding, sql);
      }
      const rows = items.map(({ record }) => ({
        org_id: record.orgId,
        audit_id: record.auditId,
        at: record.at,
        user_id: record.userId,
        client_id: record.clientId,
        request_id: record.requestId,
        tool: record.tool,
        outcome: record.outcome,
        duration_ms: record.durationMs,
      }));
      await forTenant(sql, orgId, (tx) => tx`INSERT INTO public.audit_log ${tx(rows)} ON CONFLICT (org_id, audit_id) DO NOTHING`);
      for (const { message } of items) message.ack();
      written += items.length;
    } catch (error) {
      console.error("audit: write failed, will retry", { records: items.length, ...safeErrorFields(error) });
      for (const { message } of items) message.retry({ delaySeconds: 30 });
      retried += items.length;
    }
  }
  return { written, dropped, retried };
}

// The dead-letter queue: records that failed every try. They are still in the
// Worker's logs (the "audit" line); this only says how many didn't reach Neon.
export function consumeAuditDeadLetter(messages: readonly AuditMessage[]): void {
  console.error("audit dlq: records not written to the audit log", { records: messages.length });
  for (const message of messages) message.ack();
}
