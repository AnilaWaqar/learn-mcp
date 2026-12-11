# Observability: where to look when something breaks

This server is `learn-mcp-step-19`. When a user says "it didn't work", the answer is in one of four places: **Workers Logs**, a **trace**, the **metrics**, or the company's **audit log** in Neon. This page says what each one holds, how to find one call, and what the common failures look like.

The code is in `src/observability.ts`, the audit wrapper in `src/audit.ts`, and the switches in `wrangler.jsonc` (`observability`).

## What is recorded, and what never is

Everything here says **what** happened, never **with which data**:

- **Recorded:** the tool's name, the company and user **IDs**, the client ID, our request ID, the outcome, the error type, how long it took, and names of tables, queues and workflows.
- **Never recorded:** tool arguments or results, emails, customer or product names, CSV rows, policy text, SQL text or values, tokens, secrets or connection strings. Database errors keep only their code, table and constraint (`safeErrorFields`). Any error message is passed through `redactSecrets` first, which masks URLs, tokens, JWTs, webhook secrets, emails and long key-like strings.

`test/secrets-limits-audit.test.ts` and `test/observability.test.ts` check this.

## 1. Workers Logs: one line per tool call

Every tool call writes exactly one structured line (`logToolCall`):

```json
{
  "event": "tool_call",
  "tool": "list_orders",
  "orgId": "org_…",
  "userId": "user_…",
  "clientId": "https://chatgpt.com/oauth/client.json",
  "requestId": "…",
  "outcome": "error",
  "errorType": "database",
  "durationMs": 1840
}
```

It is logged as an **object**, so Workers Logs indexes each field and you can filter on it. Calls that went fine are at log level; `error` and `exception` are at error level.

What the dashboard shows (checked 2026-12-09, step 17 prompt 7):

- Fields that are `null` are left out, so a call that went fine shows no `errorType` at all rather than `errorType: null`.
- Cloudflare adds `$workers.scriptVersion.id` (which deploy answered) and `$metadata.traceId`. Copy the trace ID to open the same call's trace: `…/observability/traces/<traceId>`.
- The list's Level and Message columns stay empty for these lines, because the message is an object. Click a line to see its fields.

**`outcome`** (the same values as the audit table):

| Outcome | Meaning |
| --- | --- |
| `ok` | The tool answered. |
| `error` | The tool returned an error to the model (see `errorType`). |
| `needs_confirmation` | It is waiting for the user to confirm (elicitation or the two-call fallback). Not a failure. |
| `rate_limited` | The caller's rate limit said no. |
| `task_started` | It started an MCP task (the report); follow the workflow. |
| `exception` | The handler threw. This is a bug: the model got a protocol error, not a helpful message. |

**`errorType`** (null when nothing went wrong):

| Error type | What failed | First place to look |
| --- | --- | --- |
| `refused` | A business rule said no (a bad cursor, a report not ready, the last admin). Usually fine. | The tool's code; it is expected behaviour. |
| `not_found` | No such report, import, invitation or member **in this company**. | Was the ID from another company or user? That is isolation working. |
| `forbidden` | A member tried an admin-only tool. | The caller's role in `list_company_members`. |
| `database` | Neon or D1 failed. | The `… database error` line with the same time (Postgres code, table, constraint), then the `db.transaction` span. |
| `queue` | A queue send failed. | The `queue.send` / `queue.sendBatch` span, then the Queues dashboard. |
| `workflow` | Starting or messaging a Workflow run failed. | The `workflow.*` span, then the Workflows dashboard for that run ID (it is the report ID). |
| `search` | Workers AI or the vector search failed. | The `… search failed` line; the AI binding's status. |
| `state` | The caller's Durable Object (draft, rate limit) couldn't be used. | The `UserState` Durable Object in the dashboard. |
| `rate_limited` | The rate limit. | Expected if the user really made that many calls. |
| `confirmation` | Waiting for the user. | Nothing to fix. |
| a class name (`TypeError`, `PostgresError`…) | An exception (`outcome: exception`). | The stack in the same invocation's logs. |

### How to find things in the dashboard

Cloudflare dashboard → **Workers & Pages** → `learn-mcp-step-19` → **Observability** (or **Logs**). Type the filters into the query box with quotes around text, for example `event = "tool_call" AND clientId = "https://chatgpt.com/oauth/client.json"`; the dashboard turns that into field filters. Typing just `tool_call` searches the text of every line instead. Useful filters:

- every failed tool call: `event = tool_call` and `outcome = error`, or `outcome = exception`
- one kind of failure: `errorType = database`
- one user's or one company's calls: `userId = …` or `orgId = …`
- everything one request did: `requestId = …` (our ID, also on queue messages, workflow runs and the audit log). Cloudflare's own `$metadata.requestId` is a different ID for the same invocation.
- slow calls: `event = tool_call` and `durationMs > 3000`
- one app: `clientId = https://chatgpt.com/oauth/client.json`

The other lines the Worker writes start with what they are about: `audit: …`, `import: …`, `events: …`, `report: …`, `<tool>: database error`. They are at warn or error level when something went wrong.

Logs are kept for **7 days**.

## 2. Traces: where the time went

Traces are on (`observability.traces.enabled`). Each request becomes a trace: a timeline of spans, each a piece of work with how long it took.

**Traced by Cloudflare without code:** the fetch handler, the queue and scheduled handlers, outgoing `fetch` calls (webhooks, the Claude API), KV reads and writes, and Durable Object calls (`UserState`).

**Custom spans this server adds** (`span()` in `src/observability.ts`):

| Span | Where | Attributes |
| --- | --- | --- |
| `db.transaction` | every tenant transaction (`forTenant`): the company setting plus the tool's queries | `orgId`, `readOnly` |
| `queue.send` | the audit record and the events announcement | `queue`, `tool` (audit) |
| `queue.sendBatch` | the bulk import's rows | `queue`, `messages` |
| `workflow.create` | starting a report run | `workflow`, `tool` |
| `workflow.status` | reading a run's state | `workflow` |
| `workflow.sendEvent` | the approval and the confirmation answer | `workflow`, `event` |
| `workflow.terminate` | cancelling a run | `workflow` |

A failing span records the exception's class name, a cleaned message and an error status. Click a span to see its attributes and its `status` (`ok` or `error`). Filtering traces on status was not checked, so to find failures start from the log lines (`outcome = error` or `outcome = exception`) and open their trace.

**What a tool call's trace looks like** (claude.ai's `start_sales_report`, version 6441c1b0, trace `660d1c72…`, 2.08 s, 16 spans):

| Span | Time | What it is |
| --- | --- | --- |
| `POST …/mcp` | 2.08 s | the whole request |
| `d1 all …`, `d1 first …` (three) | about 105 ms each | checking the token and the caller's membership, role and tier in D1 |
| `durable_object_subrequest` → `RPC call: takeWriteSlot` | 41 ms | the per-user rate limit (`UserState`) |
| `db.transaction` | 957 ms | the tenant transaction (our span) |
| `connect` | 1.72 s | the database socket through Hyperdrive. It starts with the first query and closes later, so it is usually longer than `db.transaction`. Read `db.transaction` for the database time. |
| `workflow.create` → `RPC call: create` | 565 ms | starting the report run (our span, attributes `workflow`, `tool`) |
| `queue.send` → `queue_send` | 194 ms | the audit record (our span) |

The audit queue's consumer runs as its own trace, listed with the operation `queue`.

To read one: `learn-mcp-step-19` → **Observability → Traces** (or the account's **Observability → Traces**, filtered by the Worker), open a slow or failed request. A long `db.transaction` means the database (or Hyperdrive's connection) was slow; a long gap before it usually means the Durable Object rate-limit check; many `db.transaction` spans in one call means a tool that could do its work in one transaction.

Traces are kept for **7 days**.

## 3. Metrics: is it healthy overall?

- **Worker:** `learn-mcp-step-19` → **Metrics**: invocations, subrequests, errors, CPU time, wall time and request duration, with invocations and errors split by deployed version, so you can see whether a new deploy brought errors. **Subrequests** by host shows the client metadata fetches (`claude.ai`, `chatgpt.com`) and webhooks. **Client disconnected** counts clients that hung up before the answer, for example a long tool call the client gave up on. A jump in errors with no `tool_call` error lines points at sign-in (`/token`, `/authorize`) rather than a tool.
- **Queues:** **Queues** → each `learn-mcp-step-19-*` queue: backlog, retries and messages sent to its dead-letter queue. A growing backlog means the consumer is failing; its `… will retry` lines say why.
- **Workflows:** **Workflows** → `learn-mcp-step-19-generate-sales-report`: runs by status. A run stuck in `waiting` is waiting for an approval or a confirmation.
- **Durable Objects:** **Durable Objects** → `UserState`: requests and errors.
- **Hyperdrive and Neon:** the Hyperdrive config's metrics, and Neon's **Monitoring** page for connections and slow queries.

## 4. The audit log: who did what, kept longer

Every tool call is also written to the company's own `audit_log` table in Neon (step 16), through the audit queue, under row-level security. It has the same fields as the log line except `errorType`, and it is kept after the 7 days of Workers Logs. It is how the manual pass checked which tool ChatGPT really called.

```sql
SELECT at, tool, outcome, duration_ms, client_id, request_id
FROM public.audit_log
WHERE org_id = '<company id>'
ORDER BY at DESC
LIMIT 50;
```

Run it in Neon's SQL editor as the owner. If a record is missing, look for `audit: queue send failed` or `audit dlq` lines: the log line still has the call.

## When something breaks: a checklist

1. **Get the time, the user and the app.** Ask for the time and which client. Find the user's ID from their email in D1, never by putting their email in a log.
2. **Find the call:** `event = tool_call` and `userId = …` around that time. No line at all means the call never reached a tool: check sign-in (a 401 in invocation logs), the scope check, or the client never called (the audit log will be empty too, as with ChatGPT in the manual pass).
3. **Read `outcome` and `errorType`**, then follow the table above.
4. **Open the trace** for that request to see which span was slow or failed.
5. **Follow background work** with `requestId`: the import, event and report lines carry it.
6. **Fix, then add a test** that would have caught it, and note it in `NOTES.md`.

## Cost

From 1 December 2026 Cloudflare bills stored logs and traces by volume. While this server is small, both sample every request (`head_sampling_rate: 1` in `wrangler.jsonc`). When traffic grows, lower the rates (for example `0.1` for traces) before lowering logs: the audit log in Neon still records every call.
