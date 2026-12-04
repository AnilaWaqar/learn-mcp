# Step 12 notes: Background Work with Queues

**Live server:** https://learn-mcp-step-12.anilawaqar-mcp.workers.dev/mcp (deployed 2026-12-04, prompt 7; second Cloudflare account, as in step 11)

The step 11 multi-tenant sales server (widgets, skills over MCP, per-user state in Durable Objects), now adding background bulk order imports with Cloudflare Queues, retries and a dead-letter queue.

## Prompt 1: the copy, the resources and the Neon branches (2026-12-04)

### The copy (done)

- Copied step 11's source and config into `step-12-queues/`: `src/`, `widgets/`, `scripts/`, `test/`, `tests/`, `db/`, `policies/`, `auth-migrations/`, `evals/`, `TENANCY.md`, `.dev.vars.example`, `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc` and `worker-configuration.d.ts`.
- **Not copied:** the bootcamp's `README.md` (this folder's own is unchanged), `NOTES.md`, `node_modules/`, `.wrangler/`, `dist/`, step 11's `.dev.vars` and `.dev.vars.step-11`, and step 11's screenshots (`screenshots/`, `claude.png`, `chatgpt.png`).
- Every `step-11` name became `step-12`: the Worker (`learn-mcp-step-12` in `wrangler.jsonc`), the package name, the MCP server name (`src/server.ts`), the `server:` line in both skills and in the generated playbook skill (`src/playbook.ts`), the D1, Hyperdrive and KV names in the setup comments, the origin example in `src/auth.ts`, and the branch and env-file names in comments, scripts and tests (`step-12`, `step-12-dev`, `.dev.vars.step-12`). The package description now says what step 12 adds. "Step 11" comments that say where a feature came from (the draft tools, `UserState`, the rate limit) were left as they are.
- The `UserState` Durable Object comes along unchanged. Because this is a new Worker, it gets its own Durable Object namespace (`learn-mcp-step-12_UserState`), so step 11's drafts stay in step 11.
- No queue yet: the queues and their bindings are prompt 3.

### compatibility_date: 2026-11-30, checked again

AGENTS.md says to use the day the step is created (2026-12-04, UTC). The pinned Wrangler is still 4.168.0 (workerd 1.20261123.1). A throwaway Worker run with `wrangler dev` on 2026-12-04:

| Date | Result |
| --- | --- |
| 2026-12-04 | Refused: "newest date supported by this server binary is 2026-11-30" |
| 2026-12-01 | Refused, same message |
| 2026-11-30 | Runs (`GET /` 200) |

So `compatibility_date` stays **2026-11-30**, with the reason in the comment in `wrangler.jsonc` (now saying step 12 was created on 2026-12-04).

### npm install and typecheck

- `npm install`: done. The same **4 high-severity advisories** as steps 10 and 11 (`ws`, pinned exactly by `miniflare`, reaching `wrangler` and `@cloudflare/vitest-plugin`; local tooling only, never in the deployed Worker). Same decision: left as they are, revisit in step 16.
- `npm run typecheck`: **passes**.

### Cloudflare resources on the second account (`d7b17bae…`)

- **D1** `learn-mcp-step-12-auth` (`e24b7080-ac90-423f-b5ff-436995504ec2`): all 4 auth migrations applied remotely (`0001_better_auth` to `0004_sso_provider`); its tables include `organization`, `member`, `tenants`, `ssoProvider` and `jwks`. 2 of the free plan's 10 D1 databases on this account.
- **KV** `learn-mcp-step-12-cache` (`9b80438ea9314e599353395af222128c`).
- Both ids are in `wrangler.jsonc`.
- **Hyperdrive** `learn-mcp-step-12` (`97050138699245ea8e1965b4f332970b`): `stockroom_app` on `ep-curly-meadow-bhe99s44` (the `step-12` branch's direct, not `-pooler`, host), `neondb`, caching disabled.
- **Hyperdrive** `learn-mcp-step-12-dedicated-1` (`6942fa441aea4330a2e899545de925a3`): the same host, `tenant_dedicated_1`, caching disabled.
- Both checked with `wrangler hyperdrive get`: right host, database and user, `caching.disabled: true`. 4 of the free plan's 10 Hyperdrive configs on this account. Their ids are in `wrangler.jsonc`, replacing step 11's, so step 12 never uses step 11's databases.
- The connection strings were built from `.dev.vars.step-12` inside a script and never printed.

### Neon: two new branches in `learn-mcp-2`

| Branch | From | Endpoint | Used by |
| --- | --- | --- | --- |
| `step-12` (`br-frosty-bonus-bhbvo2kf`) | `step-11` | `ep-curly-meadow-bhe99s44` | **Production** (`.dev.vars.step-12`) |
| `step-12-dev` (`br-aged-grass-bhg1om64`) | `step-11-dev` | `ep-flat-water-bhyr7yod` | **Development** and the tests (`.dev.vars`) |

- Created in the Neon Console (the learner signed in; Claude filled the form): **Branch data and schema**, **Auto-delete: Never**. The project now has 7 of its 10 branches.
- **No connection string pasted by hand this time.** A Neon branch inherits its parent's roles and passwords, so `.dev.vars` and `.dev.vars.step-12` were built from step 11's files with only the endpoint host swapped (`step-11`'s → `step-12`'s), by a script that printed nothing secret. Still no `channel_binding`; TLS still required (`sslmode=require`).
- New random `APP_ROLE_PASSWORD`s (one per branch) and a new local `BETTER_AUTH_SECRET` were generated and never printed. The local Hyperdrive strings (`stockroom_app`) use the new passwords.
- **Both branches:** `migrate.ts --all` → 0 applied, **12 already applied** in `neondb` and `tenant_dedicated_1` (inherited). `app-role.ts` → logged in as `stockroom_app` on each new endpoint, superuser false, bypasses row-level security false (this also set the new app-role password on each branch).
- Both env files are git-ignored (`git check-ignore` confirms).

### Tests (done, 2026-12-04)

**`npm test` on `step-12-dev`: 387 tests in 31 files, all passing, none failed**, the same as step 11 (about 9 minutes; widgets built first). That includes the cross-tenant suites in both tiers' databases (`neondb` and `tenant_dedicated_1`) on the new branch.

**Prompt 1 is done.** Left on purpose: no queue or queue binding yet (prompt 3).

## Prompt 2: Queues in plain words, and the plan (done, 2026-12-04; plan approved, imports admins only)

### Cloudflare Queues in plain words (from the Cloudflare docs, read 2026-12-04)

- **Producer:** code that puts messages on a queue. Here, the `bulk_import_orders` tool: it calls `env.ORDER_IMPORTS.sendBatch(...)` and answers at once. One `sendBatch` takes at most 100 messages or 256 KB; one message at most 128 KB.
- **Consumer:** the Worker's `queue(batch, env, ctx)` handler. Cloudflare calls it later with a **batch** of messages: up to `max_batch_size` (default 10, max 100), or whatever has arrived after `max_batch_timeout` seconds (default 5, max 60), whichever comes first. The same Worker that serves `/mcp` can be both producer and consumer, and can consume more than one queue.
- **At-least-once delivery:** "messages are guaranteed to be delivered at least once, and in rare occasions, may be delivered more than once." So every write the consumer makes must be safe to repeat: the docs suggest a unique ID per message used as a primary key.
- **Retries:** if the handler throws, the **whole batch** comes back, except messages already `ack()`ed. A message can also be sent back on its own with `msg.retry({ delaySeconds })`. `msg.attempts` starts at 1. After `max_retries` (default 3, max 100) the message gives up.
- **Dead-letter queue (DLQ):** where a message that gave up goes, instead of being deleted. It's an ordinary queue: it can have its own consumer. Without one, its messages are kept for a while, then deleted (4 days, says the DLQ page; the Free plan keeps every queue's messages 24 hours).
- **Free plan:** Queues are on the Free plan: 10,000 operations a day (about 3 per message: write, read, delete; a retry adds a read). One import of 500 rows is 10 messages, about 30 operations.
- **Testing:** `@cloudflare/vitest-plugin` simulates queues; `cloudflare:test` has `createMessageBatch()` and `getQueueResult()` (checked in the installed package's types), so the consumer can be tested with real batches, including which messages were acked or retried.

### The plan

**Who may import.** `create_order` is open to every member, one order at a time. A bulk import writes many orders at once, so it is **admins only**, checked when the tool is called **and again by the consumer before every batch**, from the database, never from the role captured when the import began. A member who is removed or demoted to `member` mid-import stops the rest of the import.

**The CSV.** One row is one order with one line, so each row stands on its own:
`customer_email,product,quantity,order_date` (header required, exact names; `order_date` as `YYYY-MM-DD`, not in the future, because imported orders are history). Customers and products must already exist, as with `create_order`. Limits: at most **500 rows and 64 KB** of CSV text, because the CSV travels inside the tool call through the model's context (see "Looking ahead: file uploads" below).

**Tables (Neon migration `0013_imports.sql`, both tenant databases, row-level security forced like every business table):**
- `imports`: `org_id`, `import_id` (uuid), `user_id`, `request_id`, `status` (`queued`, `running`, `finished`, `refused`), `total_rows`, `refused_reason`, `created_at`, `finished_at`. Primary key `(org_id, import_id)`.
- `import_rows`: `org_id`, `import_id`, `row_number`, `status` (`done` or `failed`), `order_id` (for done rows), `reason` (for failed rows). Primary key `(org_id, import_id, row_number)`: **this is the idempotency key.**

**The queues (`wrangler.jsonc`):**
- `learn-mcp-step-12-order-imports`: bound as producer `ORDER_IMPORTS`; consumer with `max_batch_size: 5` (5 messages × 50 rows), `max_batch_timeout: 5`, `max_retries: 3`, `retry_delay: 30`, `max_concurrency: 2` (kind to Neon), `dead_letter_queue: learn-mcp-step-12-order-imports-dlq`.
- `learn-mcp-step-12-order-imports-dlq`: a second consumer in the same Worker; `queue()` tells them apart by `batch.queue`.

**The message (one Zod 4 schema, checked again by the consumer):** `{ envelope: { orgId, userId, requestId }, importId, rows: [{ row, customer_email, product, quantity, order_date }] }`, at most 50 rows. The company and user come only from the verified token (the step 7 tenant envelope), never from the CSV or any tool input.

**`bulk_import_orders` (producer):** checks the caller is an admin, the size limits and the header; parses the rows; inserts the `imports` row through the tenant router; splits the rows into batches of 50 and sends them with `sendBatch`; returns `{ import_id, total_rows, batches }` at once. Annotations: not read-only, not destructive (it only adds), **not idempotent** (calling it twice imports twice). It counts against the step 11 write rate limit.

**The consumer, per message:**
1. Body doesn't match the schema → log and `ack()` (retrying can't fix it).
2. Re-check in D1 that the user is **still a member of that company and still an admin**. If not → mark the import `refused` with the reason, mark its unwritten rows failed ("import stopped: …"), `ack()`. Nothing is written.
3. Open the company's database through the step 7 tenant router (shared or dedicated, row-level security set per transaction) and check the import exists **in that company**. If not → log and `ack()`, nothing written.
4. For each row, in **one transaction per row**: skip it if `import_rows` already has that row number (a redelivered message); otherwise insert the order, its line and the `import_rows` row together. A retried message therefore never creates a duplicate order, and a crash mid-row leaves nothing half-done.
5. Bad data (bad date, unknown customer or product, quantity out of range) → an `import_rows` row with status `failed` and a reason the user can act on. **Not retried**: it would fail the same way.
6. Database unreachable or a timeout → `msg.retry({ delaySeconds: 30 })` for that message only. Rows already written are skipped on the next try.
7. When done + failed = total, the import is marked `finished`.

**The dead-letter consumer:** for each message that ran out of retries, marks every row of it that has no result yet as failed ("could not be written after 4 tries"), then finishes the import if that was the last, and `ack()`s. So an import never waits forever.

**`get_import_status` (read-only, idempotent):** takes an `import_id`; returns status, total, done, failed and whether it's finished, **only for imports the signed-in user started in their own company** (row-level security plus `user_id`). Failures: the first 10 with row numbers and reasons, plus a count per reason, so the answer stays small.

**Tests (Vitest in the Workers runtime):** CSV parsing and limits; the producer (admin only, message shape and envelope); the consumer with `createMessageBatch` and `getQueueResult` (good rows written, bad rows failed with reasons, **the same message delivered twice creates no duplicates**, transient errors retried, schema errors acked); **authority at run time** (the user removed mid-import, and demoted to member mid-import: remaining batches refused, nothing written); **tenant isolation** (an envelope naming another company can't find or write the import; status shows only the caller's own imports; the cross-tenant sweep covers both new tools, in both tiers); the DLQ consumer.

### Looking ahead: file uploads

The CSV travels as text inside the tool call, so it passes through the model's context and must stay small (500 rows, 64 KB). Once clients support MCP's File Uploads extension (an experimental draft, November 2026), `bulk_import_orders` would instead give the client a pre-signed upload URL to Cloudflare R2 under an `org:<orgId>:imports:<importId>.csv` key (built with the tenant helper). The client would send the file straight there over HTTPS, so the bytes never pass through the model, and the tool would take only the `import_id`. The consumer would then read the file from R2 in chunks, so the size limit could rise to what the queue and Neon can take.

### Queue or Workflow?

A queue fits here because the rows are **many independent pieces**: any order can be written in any order, retried on its own, or set aside. A Workflow (step 13) fits **one job with ordered steps**, waits and a status to check, such as "import, then recalculate the summaries, then email the admin".

## Prompt 3: creating and binding the queues (done, 2026-12-04)

Created on the second account:

```
npx wrangler queues create learn-mcp-step-12-order-imports       # id 90e7cc24393443e7baf596f0a5e006dd
npx wrangler queues create learn-mcp-step-12-order-imports-dlq   # id 6e054a4d687549b3897c88a9a044fac4
```

The step number is in both names because a queue has **one** consumer: a later step that copied this config with the same names would take this step's messages.

Bound in `wrangler.jsonc` (each setting has a comment there):

| Setting | Value | Why |
| --- | --- | --- |
| producer binding | `ORDER_IMPORTS` | `bulk_import_orders` sends with `env.ORDER_IMPORTS.sendBatch(...)` |
| `max_batch_size` | 5 | 5 messages × 50 rows per `queue()` call: few database round trips, well inside 30 s of CPU |
| `max_batch_timeout` | 5 s | a small import doesn't wait for a full batch |
| `max_retries` | 3 | 1 + 3 tries, then the dead-letter queue instead of being lost |
| `retry_delay` | 30 s | time for a sleeping Neon compute to wake or a network blip to pass |
| `max_concurrency` | 2 | a big import can't flood Neon with connections (default scales to 250) |
| `dead_letter_queue` | `learn-mcp-step-12-order-imports-dlq` | where messages that gave up go |
| DLQ consumer | same Worker, `max_batch_size` 10, `max_retries` 3, `retry_delay` 60 | marks the rows of messages that gave up as failed, so the import finishes |

`wrangler types` now gives `ORDER_IMPORTS: Queue` in `worker-configuration.d.ts`; `index.ts` exports a `queue(batch, env)` handler beside `fetch`, which hands both queues' batches to `handleQueueBatch` (`src/imports.ts`), told apart by `batch.queue`.

## Prompt 4: sending work from a tool (done, 2026-12-04)

- **Migration `0013_imports.sql`** (applied to `step-12-dev`, both tenant databases; `step-12` at deploy): `imports` and `import_rows`, with `org_id` on every row, row-level security enabled and forced, the usual `tenant_isolation` policy (`USING` and `WITH CHECK` on `app.tenant_id`), comments on every table and column, and grants without `DELETE`. `import_rows`' primary key `(org_id, import_id, row_number)` is the idempotency key. Checks keep the data honest: a done row has an `order_id` and no reason, a failed row a reason and no `order_id`; a refused import has a reason.
- **`bulk_import_orders`** (`src/import-tools.ts`): admins only (403 for a member, from the role read on this request); the CSV must be at most 64,000 characters and 500 rows, with the header `customer_email,product,quantity,order_date` (`parseOrdersCsv` in `src/imports.ts`: handles quoted values, doubled quotes, `\r\n` and a byte-order mark). It records the `imports` row through the tenant router, splits the rows into messages of 50 (`toMessages`), each with the step 7 **tenant envelope** (`tenantEnvelope(tenant)`: `orgId`, `userId`, `requestId` from the verified token), sends them in one `sendBatch`, and answers at once with `{ import_id, status: "queued", total_rows, batches }`. If the queue refuses the batch, the import is marked refused and the model is told nothing was imported.
- **Annotations:** `readOnlyHint: false`, `destructiveHint: false` (only adds), `idempotentHint: false` (the same CSV twice imports twice), `openWorldHint: false`. Being a write tool, it counts against the step 11 rate limit (`test/rate-limit.test.ts` now lists ten write tools).
- **One schema for the message** (`ImportMessage`, Zod 4): the producer's type and the consumer's check. Rows travel as the CSV's raw text; judging them is the consumer's job, so one bad row is reported instead of refusing the whole file.
- `createOrder` (`src/sales.ts`) takes an optional `orderDate`: `null` for a new sale (today, as before), the CSV's date for an imported one.

## Prompt 5: an idempotent consumer, retries and the dead-letter queue (done, 2026-12-04)

`consumeImportMessage` (`src/imports.ts`), for each message, one at a time:

1. **Schema check.** A body of the wrong shape is logged and **acked**: retrying can't fix it.
2. **Authority at run time.** `findMembership` re-reads the person's membership and role in D1 **now**, never trusting the role they had when the import began. Not a member any more, or not an admin any more → the import is marked `refused` with the reason, this message's rows are marked failed ("Not imported: the import was stopped because …"), the message is acked, and nothing is written. A later message of a refused import is refused the same way.
3. **The import belongs to this company and this person.** Through the tenant router (shared or dedicated database, row-level security set per transaction), the `imports` row must exist in the envelope's company and have been started by the envelope's user. If not → logged, acked, nothing written. (When the person has been removed there's no membership to read the tier from, so `findCompanyTier`, new in `src/membership.ts`, reads it from the tenant catalog alone.)
4. **One transaction per row** (`writeRow`): an advisory lock on `import:<id>:<row>` (two deliveries of the same row take turns), then skip the row if `import_rows` already has it, else `createOrder` (through row-level security) and the `done` row in `import_rows` together. Either both exist or neither does.
5. **Bad data is not retried.** A bad email, quantity or date (`checkRow`), or an unknown customer or product (`OrderRejected` from `createOrder`, whose transaction rolls back), becomes a `failed` row with a reason the user can act on.
6. **Database trouble is retried.** Any other error (Neon unreachable, a timeout, a missing database binding) → `message.retry({ delaySeconds: 30 })` for **that message only**; the others in the batch are acked on their own. Rows it already wrote are skipped next time. `queue()` never throws, because a throw would send the whole batch back.
7. When done + failed = total rows, the import is marked `finished`.

**Which errors retry:** only ones that might go away (the database or D1 failing). A wrong message shape, an import that isn't this company's, a person who lost the right to import, and bad row data would fail the same way every time, so they're acked and recorded.

**The dead-letter consumer** (`consumeDeadLetter`): for a message that failed every try, marks its rows that have no result yet as failed ("Couldn't be written after 4 tries because the database kept failing…"), keeps rows already written, finishes the import if that was the last, and acks. It writes no orders. So an import whose messages ran out of retries still finishes, instead of waiting until the DLQ's messages expire.

## Prompt 6: reporting status (done, 2026-12-04)

**`get_import_status`** (read-only, idempotent, not destructive): takes the `import_id`; answers only for an import **the caller started in their own company** (row-level security for the company, `user_id` for the person), otherwise "No import … that you started in this company". It returns status, `finished`, total, done, failed, still waiting, the refusal reason if any, the **first 10** failed rows with their reasons, and a count of failures per reason (the first 60 characters, top 5), so a big import's answer stays small. When it isn't finished, the text tells the model to check again in a few seconds.

### Tests (`test/imports.test.ts`, 25 tests)

- Offline: the CSV parser (quotes, `\r\n`, byte-order mark, blank lines, wrong header, empty file, too many rows, short and long lines), `checkRow` (9 kinds of bad row), and `toMessages` (50 per message, every message carrying the envelope, far below 128 KB).
- The consumer, with real batches from `createMessageBatch` and the outcome from `getQueueResult`:
  - good rows written as orders **on their CSV dates**; an unknown product and a bad date failed with reasons; the import finished;
  - **the same message delivered twice at the same moment, then a third time: still exactly one order per row**;
  - **authority at run time: the person removed after the first batch → the second batch refused, no order written**; the same for a **demotion to member**;
  - **tenant isolation:** an envelope naming another company, or another person, never reaches the import (dropped, nothing written in either company), and one company can't read the other's import by its id;
  - a message of the wrong shape acked, not retried;
  - an unreachable database: only that message retried, after 30 seconds, while the other is acked;
  - the dead-letter consumer: the row already written stays, the other is failed "after 4 tries", the import finishes.
- Through `/mcp`, with the **local queue delivering to this same Worker's `queue()`**: `bulk_import_orders` answers at once, then `get_import_status` (asked once a second, like the model would) reports it finished with the right row failed; a member gets a 403; a wrong header says what to fix; another company's user can't see the import.
- The existing sweeps now include both tools: `test/tools.test.ts` (the tool list and the ten write tools' hints), `test/rate-limit.test.ts`, `test/tenant-matrix.test.ts`, and the cross-tenant suite (`tests/tenancy/data.test.ts`: each company imports a CSV naming the other company's customer and product, and asks for the other company's import by id; the fixture gives each company an import whose failed row names its own product, a marker the leak check looks for; and `imports` and `import_rows` join the "no WHERE clause" row-level security check in both tiers' databases).

### Full suite (2026-12-04)

**`npm test` on `step-12-dev`: 412 tests in 32 files, all passing, none failed** (about 11 minutes). That is step 11's 387, plus the 25 in `test/imports.test.ts`; the cross-tenant suites (`tests/tenancy/`) and the tool sweeps now cover both new tools and both new tables, in both tiers' databases.

**Prompts 3 to 6 are done.**

## Prompt 7: deploy and test

### Deploy (2026-12-04)

1. `node --env-file=.dev.vars.step-12 scripts/migrate.ts --all`: **0013_imports applied** to `neondb` and `tenant_dedicated_1` on the `step-12` branch (production).
2. `npx wrangler whoami`: the **second** Cloudflare account (`d7b17bae…`).
3. `npm run build:widgets`: order-form 453.6 KB, orders-table 450.1 KB, sales-chart 452.4 KB.
4. `npx wrangler deploy --secrets-file <file>`, with a new random `BETTER_AUTH_SECRET` in the same version, as in steps 10 and 11. The file was in the session's scratchpad, outside the repo, never printed, and deleted straight after (checked: gone).
   - Version **`beb3704e-af91-4617-b09e-ab2dee62f7df`**. Upload 7,310 KiB (1,518 KiB gzipped). Startup 216 ms.
   - Bindings: `USER_STATE` (Durable Object), `CACHE`, **`ORDER_IMPORTS` (Queue `learn-mcp-step-12-order-imports`)**, `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_DEDICATED_1`, `AI`, `SSO_TRUSTED_ORIGINS`, `EMBEDDINGS` and `BETTER_AUTH_SECRET`.
   - Wrangler confirmed: **Producer for** `learn-mcp-step-12-order-imports`, **Consumer for** `learn-mcp-step-12-order-imports` and **Consumer for** `learn-mcp-step-12-order-imports-dlq`.
   - `wrangler secret list`: `BETTER_AUTH_SECRET`, `secret_text`.

### Smoke test (without signing in)

| Request | Result |
| --- | --- |
| `POST /mcp` (no token) | **401**, `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| `GET /.well-known/oauth-protected-resource/mcp` | **200**: resource `https://learn-mcp-step-12.anilawaqar-mcp.workers.dev/mcp`, authorization server `.../api/auth` |
| `GET /.well-known/oauth-authorization-server/api/auth` | **200** |

### The sample CSV: `sample-import.csv`

18 rows, using the demo company's customers and products (every seeded company has them):

- **Rows 1 to 12: good.** 12 different customers and products, dated 8 to 23 January 2025 (row 12's product, `"Gel pen (10-pack)"`, is quoted).
- **Rows 13 to 18: deliberately bad**, one of each kind:

| Row | Problem | Expected reason |
| --- | --- | --- |
| 13 | product `Flux capacitor` doesn't exist | No product named "Flux capacitor" |
| 14 | customer `nobody@example.com` doesn't exist | No customer with the email nobody@example.com |
| 15 | quantity `0` | must be a whole number from 1 to 1000 |
| 16 | date `28/01/2025` | must be a real date written YYYY-MM-DD |
| 17 | date `2031-01-01` | is in the future |
| 18 | only 2 values | the row has 2 values; it needs 4 |

Expected result: **12 done, 6 failed, finished.**

### Test prompts (Claude and ChatGPT)

Each person signs up afresh (step 12 has its own D1), and their company gets the demo data with `scripts/seed.ts`. Bob's company is on the dedicated tier (a `tenants` row for `HYPERDRIVE_DEDICATED_1`), Alice's on the shared tier, as in step 11.

| # | Prompt | Expected |
| --- | --- | --- |
| Q1 | "Import these past orders for my company:" followed by the whole of `sample-import.csv` | `bulk_import_orders` answers at once with an `import_id`, 18 rows, 1 batch, queued |
| Q2 | "Is my import done? Show me the rows that failed and why." (again if not finished) | `get_import_status`: finished, **12 done, 6 failed**, rows 13 to 18 with the reasons above |
| Q3 | "Show the orders for sara.malik@example.com in January 2025." | `list_orders`: the imported order for Desk lamp × 2, dated 2025-01-08 |
| Q4 | "Import the same file again?" → the model should warn it would import twice (the tool's description says each call is a new import); not run | No second import unless asked |

### Before testing: Bob in Claude (2026-12-04)

- The connector `step-12-queues` was added on claude.ai (custom connector, OAuth detected, Claude's OAuth client through CIMD). The learner signed **Bob** up on the step 12 sign-in page themself.
- D1: Bob is the admin of company `834UnUltPCSbcLFS1uxrbtcQcSVPqppt`. A `tenants` row puts it on the **dedicated** tier (`HYPERDRIVE_DEDICATED_1`).
- Seeded into `tenant_dedicated_1` on `step-12`: 5 categories, 14 products, 12 customers, 167 orders, 333 order items, 1 settings row.
- step 11's connector is still on in claude.ai and has the same sales tools, so each prompt names **step-12-queues**.

### Results in Claude (claude.ai web, Bob, 2026-12-04)

Screenshots: `claude.png` (stitched from `screenshots/claude/`; the account's usage line is cropped out).

| # | Result |
| --- | --- |
| Q1 | ✅ `bulk_import_orders` called **once** with the whole CSV (pasted, 18 rows); import `e1c7b8da-973d-4176-a984-760023990a6c` queued |
| Q2 | ✅ Claude went straight on to `get_import_status` on its own, **four times** with a wait between ("Wait for import to progress"), until it was finished: **12 imported, 6 failed**, and a table of rows 13 to 18 with the right reason each (unknown product, unknown customer, quantity 0, date not YYYY-MM-DD, date in the future, values missing). It offered to re-import the fixable rows; nothing was re-imported |
| Q3 | ✅ `list_orders` for sara.malik@example.com (orders-table widget): the imported **SO-1168, 2025-01-08, Desk lamp × 1 line, total 64.00**, between SO-1014 (2025-01-31) and SO-1002 (2025-01-04); Claude explained why the number is higher than its neighbours |
| Q4 | Not run, on purpose: Q1's single call already shows the model doesn't repeat the import |

**Checked in the database (owner role, both production databases):** the import is **only** in `tenant_dedicated_1` (Bob's dedicated database): `finished`, 18 rows, `import_rows` 12 `done` + 6 `failed`, and the 12 `done` rows point at 12 new orders. `neondb` (the shared tier) has no import and no new orders for Bob's company. From `created_at` to `finished_at` took about 51 seconds. Most likely the first delivery waited for `max_batch_timeout` (5 s) and the queue's first push to a new consumer, and the dedicated database's compute had to wake; not measured further.

### Before testing: Alice in ChatGPT (2026-12-04)

- The plugin `step-12-queues` was already added in ChatGPT Plugins, but its first connection had been approved while Bob was still signed in to the step 12 site, so ChatGPT was acting as **Bob**. Bob was signed out of the step 12 site, then the plugin's account was **reconnected** (plugin settings → Actions → Reconnect). The learner signed **Alice** up on the step 12 sign-in page themself.
- D1: Alice is the admin of company `NZJHEfS0j5gidqOOyCAOrSNErFoaE1KB`, and ChatGPT's newest OAuth consent is now Alice's. No `tenants` row, so Alice's company is on the **shared** tier (`neondb`).
- Seeded into `neondb` on `step-12`: 5 categories, 14 products, 12 customers, 167 orders, 333 order items, 1 settings row.
- Each prompt names **step-12-queues**, so ChatGPT uses this plugin and no other.

### Results in ChatGPT (chatgpt.com, free plan, Alice, 2026-12-04)

Screenshots: `chatgpt.png` (stitched from `screenshots/chatgpt/`).

| # | Result |
| --- | --- |
| Q1 | ✅ `bulk_import_orders` called **once** with the whole CSV (pasted, 18 rows): import `089fefcc-0d7c-46d4-ab75-a42ccc62eb5e`. ChatGPT asked to allow the write once ("Allow ChatGPT to use step-12-queues?"); it was allowed once |
| Q2 | ✅ ChatGPT went on to `get_import_status` by itself ("Monitored bulk order import progress and checked failed rows", 1 min 4 s) until it was finished: **12 successful, 6 failed, 18 total, 0 pending**, and a table of rows 13 to 18 with the right reason each. It offered to help fix the 6 rows; nothing was re-imported |
| Q3 | ✅ `list_orders` for sara.malik@example.com (orders-table widget shown): the imported **SO-1168, 2025-01-08, 1 line, total 64.00**, between SO-1014 (2025-01-31) and SO-1002 (2025-01-04), 3 orders, 523.00 |
| Q4 | Not run, on purpose: as in Claude, Q1's single call already shows the model doesn't repeat the import |

**ChatGPT's warning on the tool description.** Before the Q1 call, ChatGPT's approval card showed a "Suspicious Instruction" note: the tool's documentation "prescribes operational behavior and attempts to influence call handling" (classified as steering). That is our own `bulk_import_orders` description, which tells the model to call it only once per CSV and to ask the user or check `get_import_status` when unsure. It's a safety rule, not an injection, and the call worked. Writing the rule as a plain fact ("each call starts a new import, so the same CSV twice is imported twice") may avoid the flag. That is left as a possible follow-up; no change was made in this step.

**Checked in the database (owner role, both production databases), after both clients:**

| Database | Company | Import | Status | Rows done / failed | Took |
| --- | --- | --- | --- | --- | --- |
| `neondb` (shared tier) | Alice `NZJHEf…` | `089fefcc…` (ChatGPT) | finished | 12 / 6 | ~58 s |
| `tenant_dedicated_1` (Bob's dedicated database) | Bob `834UnU…` | `e1c7b8da…` (Claude) | finished | 12 / 6 | ~51 s |

Each database holds only its own company's import, and each company has its own SO-1168. Neither import reached the other company or the other database.

### The queues in the Cloudflare dashboard

Screenshots in `screenshots/dashboard/`. How to look at them: **dash.cloudflare.com → your account → Compute → Queues**.

1. `1-queues-list.png`: the **Queues** page lists `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`, both Active, with today's operations (6 of 10,000 free).
2. `2-order-imports-metrics.png`: click the queue to open its **Metrics** tab, which shows billable operations, the **Realtime Backlog** (0 messages: everything was consumed) and the **Average Consumer Lag Time** (about 36 s across both imports, waiting from sent to consumed). Lower down it shows messages ingested, acknowledged and **retried**, and the backlog over time.
3. `3-order-imports-producer-consumer.png`: the **Settings** tab shows the producer (Worker `learn-mcp-step-12`, plus HTTP Push) and the consumer (the same Worker). The batch size, retries and dead-letter queue are set in `wrangler.jsonc` (prompt 3). The **Messages** tab can list messages still waiting, and **Logs** shows the consumer's logs.
4. `4-dlq-metrics-empty.png`: the **dead-letter queue**'s Metrics tab: 0 operations, 0 backlog. That is expected. The 6 bad rows were not failed *messages*: the consumer wrote them as `failed` rows and acked the message. A message lands in the DLQ only after 4 deliveries (`max_retries: 3`), when the database can't be reached at all. If messages ever show up here, the DLQ consumer in the same Worker marks the rows that were left as failed ("Couldn't be written after 4 tries…"), so `get_import_status` still reports them.

### Fix after the tag: a slow test (2026-12-04)

`test/imports.test.ts` › "never creates a duplicate order when the same message arrives twice, even at the same moment" started failing at the 30 s limit. It wasn't a code fault: with more time it passes in about 29.5 s.
- **Why it's slow:** from this machine, a new connection to Neon takes about 2.6 s, and each query after that about 0.2 s. Every `tenantDatabase` call opens a new connection, and in the tests there's no Hyperdrive pool in front of Neon. This test makes 3 deliveries of about 5 calls each, about 15 connections. In production Hyperdrive keeps connections warm, so the server is not affected.
- **Fix (test only):** the two database `describe` blocks now have `{ timeout: 90_000 }`, with a comment saying why. `npx vitest run test/imports.test.ts`: **25 of 25 passed**.
- Found while doing step 13. The `step-12-done` tag stays on the earlier commit; this fix is a separate commit.

## Submission checklist (step 12)

- [ ] Fork synced with the bootcamp repo: **not yet**. On 2026-12-04 `panaversity/learn-mcp` `main` had 3 commits the fork lacks (`b168d0a`, `401d202`, `2201172`: the new `docs/quratulain-zero-cost-ai-workflow.md` and small edits to `AGENTS.md`, `README.md`, two docs and step 17's README; nothing in step 12). The learner syncs with **Sync fork** on github.com, then **Fetch origin / Pull** in GitHub Desktop
- [ ] All code in `step-12-queues/` and pushed to the fork: the learner commits and pushes in GitHub Desktop
- [x] No secrets committed: `.dev.vars`, `.dev.vars.step-12` and the Neon owner file are git-ignored; only `.dev.vars.example` is committed
- [x] Deployed to the learner's own Cloudflare account; `/mcp` works (live URL at the top)
- [x] **Tenant isolation:** every queue message carries the tenant envelope `{orgId, userId, requestId}` (Zod-checked). The consumer re-checks membership, role and that the import belongs to that company and user before every batch, and writes through the tenant router under row-level security. Tests cover a message pointing at another company's import (refused, nothing written) and the cross-tenant suite, which includes `imports` and `import_rows`. Live: Alice's import only in `neondb`, Bob's only in `tenant_dedicated_1`
- [x] **Authority at run time:** `test/imports.test.ts` removes the user after the first batch, and the second batch is refused with no order written; the same for a demotion to member
- [x] Works in claude.ai (Bob, dedicated tier)
- [x] Works in ChatGPT (Alice, shared tier)
- [x] `claude.png` and `chatgpt.png` in this folder, each showing an import started and its status with the failed rows
- [x] NOTES.md starts with the live `/mcp` URL
- [x] Reflection: three lines in the learner's own words (below)
- [ ] Tagged `step-12-done` and pushed: the learner does this in GitHub Desktop
- [ ] Submission form: filled once at the end (13 Dec 2026)

## Reflection

1. I learned that a tool can reply right away and hand the heavy work to a queue, so the chat never waits. A queue can deliver the same message twice, so every write has to be safe to repeat. Each message carries the company, user and request, and the role is checked again before each batch. Bad rows get marked as failed with a reason and don't stop the rest.
2. The hardest part was that ChatGPT got connected as Bob by mistake. I signed Bob out, reconnected as Alice, and then checked the database to prove each import stayed in its own company's database.
3. Next, I will learn Step 13 Workflows for jobs with ordered steps, how to upload big CSV files to R2, and how to write tool descriptions that ChatGPT won't flag as "suspicious".
