# Step 13 notes: Durable Jobs with Cloudflare Workflows

**Live server:** https://learn-mcp-step-13.anilawaqar-mcp.workers.dev/mcp (deployed 2026-12-04, prompt 6; second Cloudflare account, as in steps 11 and 12)

The step 12 multi-tenant sales server (widgets, skills over MCP, per-user state in Durable Objects, background bulk imports on Queues), now adding a durable year-end sales report job with Cloudflare Workflows and a manager's approval before it is published.

## Prompt 1: the copy, the resources and the Neon branches (2026-12-04)

### The copy (done)

- Copied step 12's source and config into `step-13-cloudflare-workflows/`: `src/`, `widgets/`, `scripts/`, `test/`, `tests/`, `db/`, `policies/`, `auth-migrations/`, `evals/`, `TENANCY.md`, `sample-import.csv`, `.dev.vars.example`, `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc` and `worker-configuration.d.ts`.
- **Not copied:** the bootcamp's `README.md` (this folder's own is unchanged), `NOTES.md`, `node_modules/`, `.wrangler/`, `dist/`, step 12's `.dev.vars` and `.dev.vars.step-12`, and step 12's screenshots (`screenshots/`, `claude.png`, `chatgpt.png`).
- Every `step-12` name became `step-13` (47 places): the Worker (`learn-mcp-step-13` in `wrangler.jsonc`), the package name (also in `package-lock.json`), the MCP server name (`src/server.ts`), the `server:` line in both skills and in the generated playbook skill (`src/playbook.ts`), the origin example in `src/auth.ts`, the D1, Hyperdrive and KV names in the setup comments, the branch and env-file names in comments, scripts and tests (`step-13`, `step-13-dev`, `.dev.vars.step-13`), and **the queue names**: `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq` in `wrangler.jsonc` and `src/imports.ts`. A queue has one consumer, so step 12 keeps its own messages.
- "Step 12" in prose that means *this* step became "step 13" (`.dev.vars.example`, `scripts/seed.ts`, `scripts/sso-register.ts`, the `compatibility_date` comment). "(step 12)" comments that say where a feature came from (the bulk import, the tenant envelope) were left as they are. The package description now says what step 13 adds.
- The `UserState` Durable Object comes along unchanged; as a new Worker, step 13 gets its own Durable Object namespace.
- No Workflow yet: that is prompt 3.

### compatibility_date: 2026-11-30, checked again

AGENTS.md says to use the day the step is created (2026-12-04, UTC; `date -u` confirmed). The pinned Wrangler is still 4.168.0. A throwaway Worker run with `wrangler dev` on 2026-12-04:

| Date | Result |
| --- | --- |
| 2026-12-04 | Refused: "newest date supported by this server binary is 2026-11-30" |
| 2026-12-01 | Refused, same message |
| 2026-11-30 | Runs (`GET /` 200) |

So `compatibility_date` stays **2026-11-30**, with the reason in the comment in `wrangler.jsonc` (now saying step 13 was created on 2026-12-04).

### npm install and typecheck

- `npm install`: done. The same **4 high-severity advisories** as steps 10 to 12 (`ws` 8.0.0 to 8.22.2, pinned by `miniflare`, reaching `wrangler` and `@cloudflare/vitest-plugin`; local tooling only, never in the deployed Worker). Same decision: left as they are, revisit in step 16.
- `npm run typecheck`: **passes**.

### Cloudflare resources on the second account (`d7b17bae…`)

`wrangler whoami` confirmed the second account first. Free-plan limits were checked before creating anything: D1 had 2 of 10, Hyperdrive 4 of 10.

- **D1** `learn-mcp-step-13-auth` (`08c60c3a-87c4-48c9-aa4f-52f9b462aadf`, region WEUR): all 4 auth migrations applied remotely (`0001_better_auth` to `0004_sso_provider`); its tables include `organization`, `member`, `tenants`, `ssoProvider` and `jwks`. Now 3 of the free plan's 10 D1 databases.
- **KV** `learn-mcp-step-13-cache` (`089395c1e12b4809a3bb2ab207badf60`).
- **Queues** `learn-mcp-step-13-order-imports` (`f057cc6f68464aa0a0e0cf23e54f7f55`) and `learn-mcp-step-13-order-imports-dlq` (`3f0f6d3250054cfb9d43effbd3710585`), so the copied bulk import works in this step without touching step 12's queues.
- **Hyperdrive** `learn-mcp-step-13` (`1ddac854de054ce487e09f4ba07f7bc4`): `stockroom_app` on `ep-delicate-bird-bh5ls6ot` (the `step-13` branch's direct, not `-pooler`, host), `neondb`, caching disabled.
- **Hyperdrive** `learn-mcp-step-13-dedicated-1` (`6d14cf3a7425449da0697d21f3550531`): the same host, `tenant_dedicated_1`, caching disabled.
- Both Hyperdrive configs checked with `wrangler hyperdrive get`: right host, database and user, `caching.disabled: true`. Now 6 of the free plan's 10. The connection strings were built from `.dev.vars.step-13` inside a script and never printed.
- The D1, KV and Hyperdrive ids are in `wrangler.jsonc`, replacing step 12's, so step 13 never uses step 12's databases.

### Neon: two new branches in `learn-mcp-2`

| Branch | From | Endpoint | Used by |
| --- | --- | --- | --- |
| `step-13` (`br-patient-bread-bhmixmdc`) | `step-12` | `ep-delicate-bird-bh5ls6ot` | **Production** (`.dev.vars.step-13`) |
| `step-13-dev` (`br-still-night-bhfdyrqc`) | `step-12-dev` | `ep-wild-wildflower-bhrf6ypl` | **Development** and the tests (`.dev.vars`) |

- Created in the Neon Console (already signed in; Claude filled the form): **Branch data and schema**, **Auto-delete: Never**. The project now has 9 of its 10 branches.
- **No connection string pasted by hand.** A Neon branch inherits its parent's roles and passwords, so `.dev.vars` and `.dev.vars.step-13` were built from step 12's files with only the endpoint host swapped, by a script that printed nothing secret. Still no `channel_binding`; TLS still required (`sslmode=require`).
- New random `APP_ROLE_PASSWORD`s (one per branch) and a new local `BETTER_AUTH_SECRET` were generated and never printed. The local Hyperdrive strings (`stockroom_app`) use the new passwords.
- **Both branches:** `migrate.ts --all` → 0 applied, **13 already applied** in `neondb` and `tenant_dedicated_1` (inherited). `app-role.ts` → logged in as `stockroom_app` on each new endpoint, superuser false, bypasses row-level security false (this also set the new app-role password on each branch).
- Both env files are git-ignored (`git check-ignore` confirms).

### Tests (2026-12-04)

**`npm test` on `step-13-dev`, first run: 410 of 412 passed, 2 failed, both on time.**
- `test/imports.test.ts` › "never creates a duplicate order when the same message arrives twice, even at the same moment": timed out after 30 s.
- `test/sales-tools.test.ts` › "gives orders created at the same moment different numbers": the database didn't answer in time, so `create_order` returned its "try again" error.

Both tests send writes at the same moment to the brand-new branch while 30 other files run beside them, so this looks like load on a cold compute, not a code fault. **Re-running just those two files gave 51 of 51 passing** (207 s). The full suite runs again after prompts 3 to 5, and that result goes below.

**Prompt 1 is done.** Left on purpose: no Workflow or Workflow binding yet (prompt 3).

## Prompt 2: Workflows in plain words, and the plan (done, 2026-12-04; plan approved)

### Cloudflare Workflows in plain words (from the docs, read 2026-12-04)
- **Durable execution:** the job is written as named steps. Cloudflare saves each finished step's result, so after a crash or a redeploy the job continues from the next step instead of starting again.
- **`step.do(name, config, fn)`:** one unit of work. The result it returns is saved (at most 1 MiB). A step that already finished is never run again; its saved result is replayed. Step names must be deterministic (no `Date.now()` or random values in them).
- **Retries:** a step that throws is retried. The default is 5 retries with exponential backoff and a 10-minute timeout per try. `NonRetryableError` stops the retries at once, and the run fails. Because a step can run again after it already did its work, every step must be idempotent.
- **`step.sleep` / `step.sleepUntil`:** pause for a time. The instance uses no CPU while it sleeps.
- **`step.waitForEvent(name, { type, timeout })`:** pause until `instance.sendEvent({ type, payload })` arrives. The default timeout is 24 h and the maximum 365 days. When it times out, it **throws**, so it must be wrapped in try/catch. An event sent early is buffered.
- **Instance:** `env.X.create({ id, params })`, `env.X.get(id).status()` (`queued`, `running`, `paused`, `waiting`, `errored`, `terminated`, `complete`, plus `output` and `error`). The current step name is **not** exposed, so the report row keeps it.
- **Rules:** keep no state outside steps (build it only from step results), open the Hyperdrive connection inside each step, and await every step.
- **Free plan:** 10 ms of CPU per step, 1,024 steps per run, 3,000 steps a day, 100 concurrent instances, finished runs kept 3 days. A waiting instance does not count toward concurrency. So the heavy work stays in SQL, and each step's result stays small.

### Design

**Names (wrangler.jsonc `workflows`):** `name: "learn-mcp-step-13-sales-report"` (workflow names are per account, so the step number keeps step 14 apart), `binding: "SALES_REPORT"`, `class_name: "SalesReportWorkflow"`, exported from `src/index.ts`.

**Params (one Zod 4 schema, `ReportParams`):** `{ envelope: { orgId, userId, requestId }, reportId, year }`. The company and user come only from the verified token (`tenantEnvelope` in `src/tenant.ts`), never from tool input. The instance id is `reportId` (a uuid).

**Migration `db/migrations/0014_sales_reports.sql`** (both tenant databases, row-level security forced, the usual `tenant_isolation` policy, no DELETE grant, comments on every table and column): table `sales_reports`:
- `org_id`, `report_id` uuid (PK `(org_id, report_id)`)
- `requested_by`, `request_id`, `year`
- `status` (`building`, `waiting_for_year_end`, `awaiting_approval`, `published`, `refused`, `expired`, `failed`), `current_step`
- `report` jsonb (null until saved), `approved_by`, `approved_at`, `published_at`, `refused_reason`
- `created_at`, `updated_at`
- CHECKs keep the data honest: published ⇒ has `report` + `approved_by`; refused ⇒ has a reason.

**The Workflow (`src/report-workflow.ts`, run logic in `src/reports.ts`):**
1. `step.do("check the request")`: Zod-check the params (bad → `NonRetryableError`). Re-check in D1 (`findMembership`, `src/membership.ts`) that the starter is still a member. If not, mark the run refused and stop. Mark the row `building`.
2. If `year` is the current year: `step.sleepUntil("wait for the year to end", 1 Jan next year UTC)`, with the row set to `waiting_for_year_end`. This is the step's real use of a sleep: a report for the running year is scheduled now and built once the year closes. Past years skip it.
3. `step.do("read orders page N")` in a loop: keyset pages of 100 orders (`order_date, order_id` after the cursor) through `tenantDatabase` (`src/tenant-db.ts`), so the shared or dedicated database is used, with row-level security set per transaction. Each page returns small per-page aggregates computed in SQL (by month, product, customer) plus the next cursor. Read-only, so it is idempotent. At most 100 pages (10,000 orders); more fails with a clear reason.
4. `step.do("compute totals")`: merges the pages in plain TypeScript into totals, 12 months, the top 10 products and the top 10 customers. Pure, so it is idempotent.
5. `step.do("save report")`: `UPDATE … SET report = $1, status = 'awaiting_approval' WHERE report_id = … AND status IN ('building', 'waiting_for_year_end')`. Running it twice gives the same row.
6. `step.waitForEvent("wait for approval", { type: "report-approval", timeout: "7 days" })`. If it times out, `step.do("mark expired")`.
7. `step.do("publish")`: **re-check now in D1** that the approver (from the event payload, set by the tool from the verified token) is **still an admin** of this company **and** the starter is still a member. If either lost the right, set `refused` with the reason and publish nothing. Otherwise `UPDATE … SET status = 'published', approved_by, approved_at, published_at WHERE status = 'awaiting_approval'`, which is idempotent.
- Each step updates `current_step` in the same transaction as its write (or with a small update), so `get_report_status` can show it.
- Retries: database steps use `{ limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "1 minute"`. Bad data or a lost right never retries.
- The run's output is `{ status, reportId }`. If a step's retries run out, the run is `errored`. The status tool shows that error and marks the row `failed`.

**Tools (`src/report-tools.ts`, registered in `src/server.ts` like `registerImportTools`, errors through `toolError`/`withDatabase` in `src/errors.ts`):**
- `start_sales_report({ year })`: any member. The year runs from 2000 to the current year. It inserts the `sales_reports` row through the tenant router, then calls `env.SALES_REPORT.create({ id: reportId, params })` and returns `{ report_id, status }` at once. If this company already has a building or awaiting report for that year, it returns that one instead of starting a second. Annotations: not read-only, not destructive, not idempotent. It counts against the step 11 write rate limit.
- `get_report_status({ report_id })`: read-only, idempotent. It first reads the row through row-level security, so another company's id gets "No report … in this company". Only then does it ask the instance's status. It returns the status, the current step, any error, and, once saved, a short summary (total revenue, orders, units, best month, top 3 products and customers). When the run isn't finished, it tells the model to check again in a few seconds.
- `approve_report({ report_id })`: **admins only** (403 for a member, from the role read on this request). The row must be in the caller's company and `awaiting_approval`. It then calls `instance.sendEvent({ type: "report-approval", payload: { approverId: tenant.userId, requestId } })`. Annotations: not read-only, not destructive, idempotent (approving twice changes nothing more). It counts against the rate limit.
- Company scope: any member of the company can see its reports (an admin must see a member's report to approve it). No tool takes a company or user id.

**While it waits:** the instance is `waiting`. It uses no CPU, doesn't count toward the 100 concurrent instances, and survives redeploys. The approval event wakes it, and the publish step runs.

### Tests (Vitest in the Workers runtime, `test/reports.test.ts`)
These use `introspectWorkflowInstance` from `cloudflare:test` (`disableSleeps`, `mockEvent`, `mockStepError`, `waitForStepResult`, `waitForStatus`):
- The happy path: start, then the report is saved with the right totals (checked against `salesTotals` in `src/sales.ts`), then approved, then published.
- A step fails twice (`mockStepError(..., 2)`) and is retried, and the report is still right. A non-retryable failure gives `failed` and a clear error.
- **Authority at run time:** the approver is **demoted to member between approval and publish** (the event is delivered after demoting them in D1, as if `approve_report` had accepted it a moment earlier), so the run is refused and **not published**. The same happens when the starter is **removed** before publish.
- The approval times out (`forceEventTimeout`), so the run is `expired`. A year still running hits `sleepUntil` (sleeps disabled in tests).
- Through `/mcp`: start returns at once, status is polled until `awaiting_approval`, then approve gives `published`. A member gets a 403 on approve. A second start for the same year returns the same report.
- **Tenant isolation:** another company's user gets "no report" from status and approve. Params carry the envelope. The cross-tenant suite (`tests/tenancy/data.test.ts` and its fixture) adds `sales_reports` and the three tools in both tiers. `test/tools.test.ts`, `test/rate-limit.test.ts` and `test/tenant-matrix.test.ts` are updated.
- vitest config: the workflow binding comes from `wrangler.jsonc`. If the plugin needs it, add `miniflare.workflows`.


## Prompt 3: the Workflow (2026-12-04)

### What was built

- **`src/report-workflow.ts`**: the `generate_sales_report` Workflow, class `GenerateSalesReport` (a `WorkflowEntrypoint`), exported from `src/index.ts`.
- **`src/reports.ts`**: what the steps do. It has the params schema (`ReportParams`, Zod 4, carrying the tenant envelope), the `sales_reports` row functions (`recordReport`, `findReport`, `markStep`, `saveReport`, `endReport`), the page query (`readOrdersPage`), the merge (`mergePages`) and the year-end time (`yearEndWait`).
- **`wrangler.jsonc`**: a `workflows` entry with name `learn-mcp-step-13-generate-sales-report`, binding `GENERATE_SALES_REPORT` and class `GenerateSalesReport`. `worker-configuration.d.ts` was regenerated. Deploying creates the Workflow, so there was nothing to create by hand.
- **Names changed from the plan:** the plan said `SalesReportWorkflow` / `SALES_REPORT` / `learn-mcp-step-13-sales-report`. Prompt 3 and "What you will build" call it the **`generate_sales_report` Workflow**, so the names now follow that.
- **Migration `0014_sales_reports.sql`** (written after the plan was approved) is applied to **both** branches. On `step-13-dev` and on `step-13`: `+ applied 0014_sales_reports.sql` in `neondb` and in `tenant_dedicated_1`, so 14 of 14 everywhere. The table has `org_id` on every row, row-level security forced, the `tenant_isolation` policy, and SELECT, INSERT and UPDATE for `stockroom_app` (no DELETE). The report is "owned by the user": `requested_by` is the starter's user id, and the run checks it.

### The steps, and why each one is safe to retry

Cloudflare may run a step again: after a failure (retries), or when the run restarts after a crash or redeploy before the step's result was saved. So running any step twice must give the same outcome.

| # | Step name | What it does | Why running it twice is safe |
| --- | --- | --- | --- |
| 1 | `check the request` | Re-reads the starter's membership in D1, then finds the row through row-level security (same company, same `requested_by`, same year). It ends the run as `refused` if the starter is no longer a member or the year hasn't started. Otherwise it reads the company's currency and works out whether to wait for the year end. | It only reads, plus updates that move the row **only from** `building`/`waiting_for_year_end`. A second run writes the same values or nothing. The current time is read **inside** the step, so a replay uses the saved value and never a new one. |
| 2 | `mark waiting for year end` + `wait for the year to end` | Only for the year still running: sets `waiting_for_year_end`, then `step.sleepUntil` 1 January next year (UTC). | The write is the same every time. A sleep is not code: the engine records it, and it uses no CPU while it waits. |
| 3 | `read orders page N` | 100 orders (keyset: `(order_date, order_id)` after the cursor), summed in SQL by month, product and customer, plus the next cursor. Also writes the progress line `reading orders, page N`. | It only reads (the progress line is the same text again). The **saved** result of page N gives the cursor for page N+1, so a retried page can never count an order twice or skip one. |
| 4 | `compute totals` | Merges the saved pages in plain TypeScript: totals, 12 months, top 10 products and customers. Money is added in whole cents, and ties are broken by name. | It's pure: the same pages always give the same report. |
| 5 | `save report` | Authority at run time: it re-checks the starter is **still** a member right before the write. Then it does `UPDATE … SET report, status = 'awaiting_approval' WHERE status IN ('building', 'waiting_for_year_end')`. | The WHERE matches only a run still in progress. The second time, the row is already `awaiting_approval`, so nothing changes and the first totals stay. (A test saves twice with different totals and keeps the first.) |
| – | `mark failed` / `mark too big` | If a step runs out of retries, the catch records `failed` with a reason, then rethrows so the run ends as `errored`. More than 100 pages also ends as `failed`. | The same "only from in progress" WHERE. |

- **Retries:** steps that use Neon or D1 have `{ limit: 3, delay: "10 seconds", backoff: "exponential" }` and a 1-minute timeout. Bad params throw `NonRetryableError` before any step runs, because retrying can't fix them.
- **Tenant scope:** the params are `{ envelope: { orgId, userId, requestId }, reportId, year }`. Every query goes through `tenantDatabase` (the tenant router) with the company from the envelope, so the shared or the dedicated database is used, with `app.tenant_id` set for each transaction. A report id from another company isn't found (row-level security), so the run ends as `not_found` and writes nothing.
- **Approval** (`waitForEvent`, then publish) comes in prompt 5, and the **tools** in prompt 4. For now a run ends at `awaiting_approval`.

### Tests: `test/reports.test.ts` (21 tests, all passing; 2026-12-04)

The tests run real Workflow instances in the test runtime, with `introspectWorkflowInstance` (sleeps and retry delays turned off).
- Offline: `ReportParams` refuses a missing or partial envelope, an extra company field, a non-uuid id and a bad year. `mergePages` adds up exactly in cents, ranks ties by name and gives the same result in any page order. `yearEndWait` is checked too.
- The happy path: 2025 for a seeded company (167 orders) is read as **2 pages**, and the totals equal `salesTotals` (what `get_sales_summary` uses). The row ends `awaiting_approval`.
- **Retry:** `read orders page 1` fails twice and is retried, and the totals are still exact (page 1 isn't counted three times).
- **Retries run out:** `read orders page 2` fails 4 times, so the run is `errored` and the row is `failed` with a reason.
- **This year:** the run records `waitUntil = <next year>-01-01T00:00:00.000Z`, then (sleep skipped) reads and saves. **Next year** is refused.
- **Authority at run time:** a starter removed before the run is `refused` with no report. A starter removed after the first check (its saved result played back) is refused at **save** and nothing is saved.
- **Tenant isolation:** another company's envelope with this company's report id ends as `not_found`, and so does another member of the same company (not the starter). Both rows stay untouched.
- **Idempotent save:** saving twice keeps the first totals.
- One run takes about 20 s against Neon from here, so these tests have a 90 s limit.

### Full suite after prompt 3 (2026-12-04)

**`npm test`: 432 of 433 passed** (33 files, 659 s). The one that failed is the step 12 test `test/imports.test.ts` › "never creates a duplicate order when the same message arrives twice, even at the same moment". It timed out at 30 s.
- It also fails when run **on its own**, both here and **in `step-12-queues`** (same test, step 12's own code and branch, 2026-12-04). So prompt 3 didn't cause it: it was already there. In prompt 1 it passed when re-run alone, so it is on and off.
- **Investigated (2026-12-04): it was slow, not stuck.** There was no stuck session or lock on `step-13-dev` (`pg_stat_activity` showed nothing active). With `--testTimeout=180000` it **passes** in 29.6 to 29.7 s, right at the 30 s limit. I had guessed it ran out of the runtime's open connections; that was wrong.
- **Root cause:** a new connection from this machine to Neon takes about **2.6 s** (TCP + TLS + Postgres login), and each query after that about 0.2 s (measured with a small postgres.js script on `step-13-dev`). Every `tenantDatabase` call opens a new connection. In the tests the local Hyperdrive binding connects straight to Neon, with **no pool**, so each call pays the 2.6 s. This test makes 3 deliveries of about 5 database calls each, so about 15 connections, roughly 30 s. In production Hyperdrive keeps warm connections next to the Worker, so the code needs no change.
- **Fix (test only):** the two database `describe` blocks in `test/imports.test.ts` now have `{ timeout: 90_000 }`, with a comment saying why, the same as `test/reports.test.ts`. `npx vitest run test/imports.test.ts`: **25 of 25 passed**. The test itself checks the same things as before.
- `step-12-queues` has the same test with the same 30 s limit and fails the same way. Step 12 is already committed, so it hasn't been changed.
- Every other test passes, including all 21 in `test/reports.test.ts` and the cross-tenant suite.

**Prompt 3 is done.**

## Prompt 4: the tools (2026-12-04)

### `start_sales_report({ year })` (`src/report-tools.ts`)
- Any member of the company can start one. `year` is 2000 to 2100 in the schema, and the tool refuses a year that hasn't started yet with a clear message.
- **The envelope comes from the token:** `tenantEnvelope(tenant)` gives `{ orgId, userId, requestId }`, and that becomes the Workflow's params `{ envelope, reportId, year }`. The tool takes no company or user id.
- **It answers at once:** it records the `sales_reports` row through the tenant router, calls `env.GENERATE_SALES_REPORT.create({ id: reportId, params })` and returns `{ report_id, year, status: "building", existing: false }`. The run's id is the report's id.
- **No double report:** `startOrFindReport` (`src/reports.ts`) takes `pg_advisory_xact_lock` per company and year. If that year already has a report that is `building`, `waiting_for_year_end` or `awaiting_approval`, it returns that one with `existing: true`. Two starts at the same moment get the same id, and the test finds one row.
- If `create` fails, the row is marked `failed` ("the background run couldn't be started") and the model is told to try again.
- **Annotations:** `readOnlyHint: false`, `destructiveHint: false` (it only adds a report), `idempotentHint: false` (once a report is finished, the same call starts a new one), `openWorldHint: false`. Being a write, it counts against the step 11 rate limit (20 a minute), automatically.

### `get_report_status({ report_id })`
- **It reads the row first, through row-level security.** Another company's id gets "No report … in this company." with no structured content, and that company's Workflow run is never asked.
- Then it asks the engine: `workflow.get(id).status()` gives `run_status` (`queued`, `running`, `waiting`, `complete`, `errored` and so on, or `unknown` if the engine no longer has the run; the Free plan keeps finished runs for 3 days).
- It returns `status` (from the row), `current_step`, `run_status`, `finished`, `started_by_you`, `error` and, once the report is saved, a short **summary**: currency, revenue, orders, units, the best month and the top 3 products and customers (the row keeps the top 10).
- **The error is always our own words** (the row's reason), never the engine's raw error, which could carry database details. If the run stopped (`errored`) while the row still says `building`, it says "the run stopped before it could save the report".
- The text ends with what to do next: check again in a few seconds, wait for the year end, or (prompt 5) an admin must approve it.
- **Annotations:** read-only, not destructive, idempotent, not open-world.
- **Company scope:** any member sees every report of their own company, whoever started it, because the admin who approves (prompt 5) must see a member's report. `started_by_you` says whose it is.

### Tests (2026-12-04)
- `test/reports.test.ts`, now **26 tests, all passing**. New, through `/mcp`:
  - Rae, a **member** with a token for Ivy's company (signed in again, choosing it), starts 2025. The tool answers at once with `building`. Polling `get_report_status` every 2 s reaches `awaiting_approval`, and the summary's orders and revenue equal `salesTotals`.
  - Ivy, an admin of the same company, sees Rae's report (`started_by_you: false`).
  - Two starts for 2024 at the same moment give **the same id** and one row (`existing` true for one of them).
  - A future year and a year before 2000 are refused, and so is an id that isn't a uuid.
  - Zed (another company) gets "No report … in this company" for Ivy's id, with no structured content.
- A mistake I made in the test, and fixed: at first Rae started the report with her own token, which is for **her own** company (being added to Ivy's company doesn't change her token). So the report was built, correctly, in her empty company with 0 orders. The test now signs her in again choosing Ivy's company (`reconnectUser`).
- **The tool lists** were updated: `test/tools.test.ts` has the two new names and `start_sales_report` among the writes (now eleven). `test/rate-limit.test.ts` has `start_sales_report` in `WRITE_CALLS` ("all eleven"). `test/tenant-matrix.test.ts` adds a start for the caller's own company and a guessed id.
- **The cross-tenant suite** (`tests/tenancy/`): the fixture seeds one saved report per company, Alice's in the shared database and Bob's in the **dedicated** one. Each report's top product and customer are that company's markers. `data.test.ts` tries `start_sales_report` and `get_report_status` with the other company's report id in both directions, and `sales_reports` joins the "query with its WHERE clause removed" tables (12 tables, both databases). All passing.

### Full check after prompt 4 (2026-12-04)
- `npm run typecheck`: **passes** (`wrangler types`, then `tsc` for src, test and widgets).
- `npm test`: **438 of 438 passed**, 33 files, 676 s. That includes the step 12 import test, now that it has 90 s.

**Prompt 4 is done.**

## Prompt 5: waiting for approval, then publish (2026-12-04)

### The two new steps (`src/report-workflow.ts`)
6. **`wait for approval`:** after the save step, `step.waitForEvent("wait for approval", { type: "report-approval", timeout: "7 days" })`. When the time runs out, the wait **throws**, so it has its own try/catch. Then `mark expired` sets `expired` with the reason "no admin approved it within 7 days", and that isn't counted as a failure. Why 7 days: it covers a weekend and a holiday, and a forgotten report is never published by surprise months later.
7. **`publish`:** **authority at run time**, re-checked right before publishing, in D1:
   - the event's payload must pass `ApprovalPayload` (Zod: `{ approverId, requestId }`), or the run is refused with "the approval didn't say who approved it";
   - the approver must **still be an admin** of this company, or it's refused with "the person who approved it is no longer an admin of the company";
   - the starter must **still be a member**, or it's refused with "the person who started it is no longer a member of the company".
   - If either lost the right, `closeAwaiting` ends the run as **`refused`** with that reason, and nothing is published. Otherwise `publishReport` sets `published`, `approved_by`, `approved_at` and `published_at`. Both writes only move a row that is still `awaiting_approval`, so running the step twice publishes once, with the first approver kept (a test checks this).

### What happens to the instance while it waits
- After the save step, the run reaches `waitForEvent` and **stops running**. Cloudflare keeps its saved step results and its place in the code, and the instance's status is **`waiting`**. Nothing is held in memory.
- While it waits it uses **no CPU** and costs nothing. A waiting instance **doesn't count** toward the plan's limit of concurrent instances, and it **survives redeploys and restarts**: a new version of the Worker picks it up.
- `approve_report` calls `instance.sendEvent({ type: "report-approval", payload })`. The engine wakes the instance and **replays** it: the finished steps return their saved results without running again, and `waitForEvent` returns the event. Then `publish` runs. An event sent before the run reached the wait is kept and delivered when it gets there.
- If no event comes within 7 days, `waitForEvent` throws, and the run ends as `expired`.
- **In the local test engine** (Miniflare) a waiting run reports `running`, not `waiting` (checked: 10 status reads, 0.5 s apart, all `running`). So the tests wait for the save step's result rather than that status. The row's own status (`awaiting_approval`) is what the tools use. On the deployed Worker the dashboard should show `Waiting`; prompt 6 checks that.

### `approve_report({ report_id })` (`src/report-tools.ts`)
- **Admins only**, from the role read on this request. A member gets `Forbidden (403): only company admins can approve reports…`. The run checks the role **again** before publishing, because it may change in between.
- **The row first**, through row-level security: another company's id gets "No report … in this company", and its run is never sent anything.
- `published` already: it says "already published" (`approval_sent: false`), changing nothing. Any other status apart from `awaiting_approval` (building, refused and so on) is refused with what to do next.
- Otherwise it sends the event with `{ approverId: tenant.userId, requestId }`, taken from the verified token and never from the input, and answers at once (`approval_sent: true`), telling the model to check `get_report_status`.
- **Annotations:** not read-only, not destructive (publishing removes nothing), **idempotent** (approving twice publishes once), not open-world. It's a write, so it counts against the rate limit.
- `get_report_status` now says, for `awaiting_approval`, that an admin approves it with `approve_report` and that it expires after 7 days.

### Tests (2026-12-04)
- `test/reports.test.ts`, now **31 tests**:
  - **Published:** after an admin's approval, `published` with `approved_by` = Ivy. Publishing again keeps Ivy as the approver.
  - **Checklist: the approver is demoted between approval and publish.** Ada, an admin, approves. Before the publish step runs she is demoted to `member` in D1, then the approval event arrives. The run ends as **`refused`** with "the person who approved it is no longer an admin of the company", and `approved_by` and `published_at` stay **null**.
  - **The starter is removed while the run waits**, so it's refused and not published.
  - An approval with a bad payload is refused. **No approval in time** (`forceEventTimeout`) gives `expired`, with the reason.
  - **Through `/mcp`:** a member's `approve_report` gets a 403 and the report keeps waiting. The admin approves Rae's report, and polling `get_report_status` reaches `published`. Approving again says "already published". A report still building can't be approved. **Zed (another company, an admin) gets "No report"** from both `get_report_status` and `approve_report`, and the report is untouched.
- The existing Workflow tests now wait for the `save report` step, because a run no longer ends at `awaiting_approval`: it waits.
- **The tool lists:** `test/tools.test.ts` (twelve writes; `approve_report` idempotent), `test/rate-limit.test.ts` ("all twelve"), `test/tenant-matrix.test.ts`, and the cross-tenant suite. In `tests/tenancy/data.test.ts` each admin tries `approve_report` on the other company's report, and a check confirms Bob's report (dedicated database) is still `awaiting_approval` with `approved_by` null.
- `test/reports.test.ts`, `test/tools.test.ts`, `test/rate-limit.test.ts`, `test/tenant-matrix.test.ts` and `tests/tenancy/data.test.ts`: **103 of 103 passed**.

### Full check after prompt 5 (2026-12-04)
- `npm run typecheck`: **passes**.
- `npm test`: **446 of 446 passed**, 33 files, 710 s.

**Prompt 5 is done.**

## Prompt 6: deploy and test

### Deploy (2026-12-04)

1. Migration `0014_sales_reports.sql` was already applied to the **`step-13`** branch (production) in prompt 3, in both `neondb` and `tenant_dedicated_1`.
2. `npx wrangler whoami`: the **second** Cloudflare account (`d7b17bae…`). `wrangler workflows list` before the deploy: no Workflows in the account.
3. `npm run build:widgets`: order-form 453.6 KB, orders-table 450.1 KB, sales-chart 452.4 KB.
4. `npx wrangler deploy --secrets-file <file>`, with a new random `BETTER_AUTH_SECRET`, as in steps 10 to 12. The file was in the session's scratchpad, outside the repo, never printed, and deleted straight after (checked: gone).
   - Version **`67852e02-32ec-4701-89cd-a417e3c0d540`**. Upload 7,340 KiB (1,525 KiB gzipped). Startup 212 ms.
   - Bindings: `USER_STATE` (Durable Object), **`GENERATE_SALES_REPORT` (Workflow, class `GenerateSalesReport`)**, `CACHE`, `ORDER_IMPORTS`, `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_DEDICATED_1`, `AI`, `SSO_TRUSTED_ORIGINS`, `EMBEDDINGS` and `BETTER_AUTH_SECRET`.
   - Wrangler confirmed: Producer and Consumer for `learn-mcp-step-13-order-imports`, Consumer for its DLQ, and **`workflow: learn-mcp-step-13-generate-sales-report`**.
   - `wrangler secret list`: `BETTER_AUTH_SECRET`, `secret_text`.
   - `wrangler workflows list`: `learn-mcp-step-13-generate-sales-report`, script `learn-mcp-step-13`, class `GenerateSalesReport`.

### Smoke test (without signing in)

| Request | Result |
| --- | --- |
| `POST /mcp` (no token) | **401**, `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| `GET /.well-known/oauth-protected-resource/mcp` | **200**: resource `https://learn-mcp-step-13.anilawaqar-mcp.workers.dev/mcp`, authorization server `.../api/auth` |
| `GET /.well-known/oauth-authorization-server/api/auth` | **200** |

### Test prompts (Claude and ChatGPT)

Each person signs up afresh (step 13 has its own D1), and their company gets the demo data with `scripts/seed.ts` (167 orders, all in 2025). As in step 12, Bob's company is on the **dedicated** tier (Claude) and Alice's on the **shared** tier (ChatGPT). Each prompt names **step-13-cloudflare-workflows**, so the client uses this connector and no older one.

| # | Prompt | Expected |
| --- | --- | --- |
| R1 | "Using step-13-cloudflare-workflows, start the 2025 sales report for my company." | `start_sales_report` answers **at once** with a `report_id`, status `building` |
| R2 | "Is that report ready? Keep checking until it has finished, then summarise it." | `get_report_status`, called again until `awaiting_approval`, with the summary: **167 orders**, the revenue, the best month, and the top 3 products and customers. It says an admin must approve it |
| R3 | "Start the 2025 report again." | `start_sales_report` returns **the same `report_id`** (`existing: true`) and doesn't start a second |
| R4 | "Approve that report so it's published, then check it." | `approve_report` (the signed-in user is the company's admin) sends the approval. Then `get_report_status` shows **`published`** |

### Where to watch the runs in the Cloudflare dashboard

**dash.cloudflare.com → your account → Compute (Workers) → Workflows → `learn-mcp-step-13-generate-sales-report`.**
- The Workflow's page lists its **instances** (one per report; the instance id is the `report_id`), with each one's status: `Running`, `Waiting` (paused at `wait for approval`, using no CPU), `Complete` or `Errored`.
- Click an instance to see its **steps in order**: `check the request`, `read orders page 1`, `read orders page 2`, `compute totals`, `save report`, `wait for approval`, `publish`. Each shows its start time, how long it took, its **output** (for example a page's totals and the next cursor), and **how many tries** it took.
- The instance's params (the tenant envelope, the report id and the year) and its final output (`{ reportId, status }`) are shown there too.
- Also from the terminal: `npx wrangler workflows instances list learn-mcp-step-13-generate-sales-report` and `npx wrangler workflows instances describe learn-mcp-step-13-generate-sales-report <report_id>`.

### How to test that a failed step is retried

- **Automatically (the reliable way):** `npx vitest run test/reports.test.ts -t "retries"`. The test makes `read orders page 1` throw twice (`mockStepError(..., 2)`) with no wait between tries. The engine retries it, and the report's totals still equal `salesTotals` exactly, so page 1 isn't counted three times. A second test makes `read orders page 2` fail all 4 tries: the run ends `errored`, and the row is `failed` with "a step kept failing after its retries".
- **On the deployed Worker:** a real failure (Neon waking up, a network blip) shows in the instance's step list as **more than one attempt** for that step, with each attempt's error, 10 s, 20 s and 40 s apart (`DATABASE_STEP`: 3 retries, exponential backoff). Nothing is added to the production code just to make it fail on purpose. The test above covers that.

### Claude (claude.ai, Bob, dedicated tier), 2026-12-04

Bob signed up afresh on the step 13 server. A `tenants` row put his company ("Bob's company") on the **dedicated** tier (`HYPERDRIVE_DEDICATED_1`), and `scripts/seed.ts` filled `tenant_dedicated_1` on the `step-13` branch with 5 categories, 14 products, 12 customers, 167 orders, 333 order items and 1 settings row. The connector `step-13-cloudflare-workflows` was added in claude.ai. Claude found OAuth by itself and signed in with its own client metadata document (CIMD).

| # | What Claude did | Result |
| --- | --- | --- |
| R1 + R2 | `start_sales_report`, then `list_my_companies`, then `get_report_status`, waited, and `get_report_status` again | Report `a1e35fb6-…`, **awaiting approval**: USD 24,889.74 from **167 orders** (744 units). Best month May (USD 2,812.93). Top products: Ergonomic chair, Mechanical keyboard, Webcam HD. Top customers: Hina Raza, Chen Wei, Priya Sharma. It said an admin must approve it, and **didn't approve on its own**: it asked first |
| R3 | `start_sales_report` again | The **same report** came back, and no second one was built. Claude explained that a new 2025 report can only start once this one is approved or expires (after 7 days) |
| R4 | `approve_report`, waited, then `get_report_status` | **published**, with the same figures |

**Checked in the database and in Workflows afterwards:**
- `sales_reports` in `tenant_dedicated_1` has exactly one row: `a1e35fb6-677f-461f-8cf6-ce4e9effac69`, status `published`, 167 orders, USD 24,889.74. Those totals match a direct SQL sum over Bob's 2025 orders.
- `requested_by` and `approved_by` are both Bob. It was created at 07:18:18 UTC, and approved and published at 07:20:17 UTC.
- The shared database (`neondb`) has **no** report for Bob's company, so the dedicated tier kept his data where it belongs.
- `wrangler workflows instances describe`: the instance is **Completed**. It went through each step once (no retries), and each step took 0 to 2 s. The run did no work during the wait for approval.
- What I learned while it waited: `wrangler workflows instances list` showed the instance as **Running** even while it was paused, but its step list showed `wait for approval` as **"Waiting for event"**. So check the step list, not only the instance status, to see that a run is waiting. The local test engine does the same: it reports `running`, which is why the tests wait for the `save report` step result rather than a `waiting` status.

Screenshots: `claude.png` (the whole conversation, R1 to R4), with the separate frames in `screenshots/claude/`. The account's usage line is painted out.

### ChatGPT (ChatGPT Plugins, Alice, shared tier), 2026-12-04

The server was added in ChatGPT Plugins as a custom MCP server named `step-13-cloudflare-workflows` (OAuth). Alice signed up afresh on the step 13 server, and her company ("Alice's company", `EFRkKSYa…`) stayed on the **shared** tier. `scripts/seed.ts` copied the demo data into it on the `step-13` branch's `neondb`: 5 categories, 14 products, 12 customers, 167 orders, 333 order items and 1 settings row.

| # | What ChatGPT did | Result |
| --- | --- | --- |
| R1 + R2 | `start_sales_report`, then checked the status until it was ready | Report `db4cd653-…`, **awaiting approval**, with the same figures as Bob's (the same demo data): USD 24,889.74 from **167 orders** (744 units). Best month May (USD 2,812.93). Same top 3 products and customers. It said an admin must approve it |
| R3 | `start_sales_report` again | It returned **the existing report**, and no new one was made ("nayi report create nahi hui") |
| R4 | `approve_report`, then `get_report_status` | **ChatGPT asked first** ("Allow ChatGPT to use step-13-cloudflare-workflows? Approves a pending year-end sales report for publication"), because `approve_report` isn't read-only. After "Allow once": **published** |

**Checked afterwards:**
- `sales_reports` (shared `neondb`, Alice's company) has one row: `db4cd653-6b08-4521-bb97-6e9984f2b66f`, `published`.
- `requested_by` and `approved_by` are both Alice. It was created at 09:52:35 UTC, and approved and published at 09:54:25 UTC.
- A direct SQL sum over Alice's 2025 order lines gives 744 units and USD 24,889.74, the same as the report.
- `wrangler workflows instances describe`: **Completed** in 2 minutes, most of that spent waiting for the approval. The `check the request` output shows `tier: shared` and `databaseBinding: HYPERDRIVE`. The other steps (page 1, page 2, compute totals, save, wait for approval, publish) each succeeded on the first try.

**Problems while connecting, and what fixed them:**
- **The consent link expired.** The server's sign-in and consent links last 10 minutes. One was left open for over an hour, so "Allow" gave "Something went wrong. Try again." This is the expected behaviour for an expired signed link. Starting **Connect** again gives a new link.
- **Connect got stuck.** After that failed attempt, ChatGPT's **Connect** button stayed disabled (a spinner) in that browser tab. A **new tab** showed it enabled again.
- **The wrong account got connected.** The browser was still signed in to the step 13 server as Bob (from the Claude test), so the first connection went straight to "Allow" **as Bob**. That run built one extra 2025 report for Bob's company (`3822c822-…`). It's left `awaiting_approval` and will expire after 7 days, which also exercises the expiry path. To connect Alice instead, I signed Bob out of the server (`POST /api/auth/sign-out`), disconnected the account in the plugin's settings and connected again. This time the server showed its sign-in page, and Alice created her account there.
- **Lesson:** when testing two people in one browser, sign out of the server between them. The consent page connects whoever is already signed in.

Screenshots: `chatgpt.png` (R1 to R4), with the separate frames in `screenshots/chatgpt/`.

## Submission checklist (step 13)

- [x] Fork synced with the bootcamp repo: on 2026-12-04 the learner synced the fork on github.com (merge `90f57a1`, bringing in `f3eb3a5` and `d55d57e`) and pulled it. Those commits add an ungraded **Practice questions** section to every step's README and the optional exam-preparation steps 22 to 24; nothing in this step's submission checklist changed
- [ ] All code in `step-13-cloudflare-workflows/` and pushed to the fork: the learner commits and pushes in GitHub Desktop
- [x] No secrets committed: `.dev.vars` and `.dev.vars.step-13` are git-ignored; only `.dev.vars.example` is committed. The deploy's `BETTER_AUTH_SECRET` file was in the scratchpad and was deleted
- [x] Deployed to the learner's own Cloudflare account; `/mcp` works (live URL at the top)
- [x] **Tenant isolation:** every Workflow run carries the tenant envelope `{orgId, userId, requestId}` (`ReportParams`, Zod-checked). `check the request` re-checks membership and finds the company's database through the tenant router, and every database step writes under row-level security. `get_report_status` and `approve_report` read the report row through row-level security first, so another company's id gets "No report …" (tests, plus the cross-tenant suite with `sales_reports`). Live: Bob's reports only in `tenant_dedicated_1`, Alice's only in `neondb`
- [x] **Authority at run time:** `test/reports.test.ts` demotes the approver between the approval and the publish step, and the report ends `refused` ("the person who approved it is no longer an admin of the company"), not published. Removing the starter while the run waits is also tested
- [x] Works in claude.ai (Bob, dedicated tier)
- [x] Works in ChatGPT (Alice, shared tier)
- [x] `claude.png` and `chatgpt.png` in this folder, each showing a report started, checked until it finished, and approved
- [x] NOTES.md starts with the live `/mcp` URL
- [x] Reflection: three lines in the learner's own words (below)
- [ ] Tagged `step-13-done` and pushed: the learner does this in GitHub Desktop
- [ ] Submission form: filled once at the end (13 Dec 2026)

## Reflection

1. What I learned: A Workflow splits a job into ordered steps and saves each step's result. When a step fails, only that step is retried, so every step must be safe to run twice. A run can wait days for an approval without using CPU, and right before publishing it checks that the approver is still an admin.
2. What was hard, and how I solved it: Connecting ChatGPT was the hardest part. The sign-in link expired after 10 minutes, the Connect button froze, and the first connection signed in as Bob because the browser still had his session. I opened a fresh tab, signed Bob out and reconnected as Alice. I then checked the database to confirm that each company's reports stayed in that company's own database.
3. What I'll learn next: In step 14, I'll learn how MCP Tasks can run on top of this Workflow so the client can track a long job itself. I also want better ways to monitor Workflow runs. Right now a waiting run shows as "Running", and you only see "Waiting for event" in its step list.
