# Step 14 notes: Long-Running Work with Tasks

**Live server:** https://learn-mcp-step-14.anilawaqar-mcp.workers.dev/mcp

The step 13 multi-tenant sales server (widgets, skills over MCP, per-user state in Durable Objects, background bulk imports on Queues, year-end sales reports on Cloudflare Workflows), now exposing the report job through the MCP Tasks extension.

## Prompt 1: the copy, the resources and a new Neon project (2026-12-04)

### The copy (done)

- Copied step 13's source and config into `step-14-tasks/`: `src/`, `widgets/`, `scripts/`, `test/`, `tests/`, `db/`, `policies/`, `auth-migrations/`, `evals/`, `TENANCY.md`, `sample-import.csv`, `.dev.vars.example`, `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc` and `worker-configuration.d.ts`.
- **Not copied:** the bootcamp's `README.md` (this folder's own is unchanged), `NOTES.md`, `node_modules/`, `.wrangler/`, `dist/`, step 13's `.dev.vars` and `.dev.vars.step-13`, and step 13's screenshots (`screenshots/`, `claude.png`, `chatgpt.png`).
- Every `step-13` name became `step-14` (21 files). These include:
  - the Worker (`learn-mcp-step-14`), the package name (also in `package-lock.json`) and the MCP server name
  - the `server:` line in both skills and in the generated playbook skill
  - the origin example in `src/auth.ts`, the setup comments, and the branch and env-file names in scripts and tests
  - **the queues:** `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq`
  - **the Workflow:** `learn-mcp-step-14-generate-sales-report` (in `wrangler.jsonc` and `src/report-workflow.ts`)

  A queue has one consumer, and Workflow names are per account, so step 13 keeps its own messages and runs.
- "Step 13" in prose that means *this* step became "step 14":
  - the first line of `.dev.vars.example`, `scripts/seed.ts` and `scripts/sso-register.ts`
  - the `compatibility_date` comment, and the Workflow comment, which now says step 15's copy gets its own name
  - the package description, which now says what step 14 adds

  Comments that say where a feature came from, such as "(step 13)" on the report code, were left as they are.
- The Durable Object, the queue consumers and the Workflow come along unchanged. As a new Worker, step 14 gets its own Durable Object namespace and its own Workflow.

### compatibility_date: still 2026-11-30

Today is 2026-12-04 (UTC). The pinned Wrangler is still 4.168.0. I tested a throwaway Worker with `wrangler dev`:

| Date | Result |
| --- | --- |
| 2026-12-04 | Refused: "newest date supported by this server binary is 2026-11-30" |
| 2026-12-01 | Refused, same message |
| 2026-11-30 | Runs (`GET /` 200) |

So `compatibility_date` stays **2026-11-30**, and the comment in `wrangler.jsonc` says why.

### npm install and typecheck

- `npm install`: done. It shows the same 4 high-severity advisories as steps 10 to 13 (`ws`, pinned by `miniflare`; this is local tooling only, never in the deployed Worker). Same decision as before: left as they are, revisit in step 16.
- `npm run typecheck`: **passes**.

### Cloudflare resources on the second account (`d7b17bae…`)

`wrangler whoami` confirmed the second account first. Before creating anything I checked the free-plan limits: D1 had 3 of 10 and Hyperdrive 6 of 10.

- **D1** `learn-mcp-step-14-auth` (`41be3ac2-d702-45e0-8784-0569a5c9f76b`). All 4 auth migrations are applied remotely (`0001_better_auth` to `0004_sso_provider`, checked in `d1_migrations`). Now 4 of 10.
- **KV** `learn-mcp-step-14-cache` (`c7e4fba9b5314994b93fbbe338c7cec5`).
- **Queues** `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq`.
- **Hyperdrive** `learn-mcp-step-14` (`400be52843244e03a100b8de3e95e4f3`): `stockroom_app` on the `step-14` branch's direct host, `neondb`, caching disabled.
- **Hyperdrive** `learn-mcp-step-14-dedicated-1` (`97f099d9bd814677aad5dd2af64c636b`): the same host, `tenant_dedicated_1`, caching disabled.
- I checked both Hyperdrive configs with `wrangler hyperdrive get`: right host, database and user, and `caching.disabled: true`. Now 8 of 10. A script built the connection strings from `.dev.vars.step-14` and never printed them.
- The D1, KV and Hyperdrive ids are in `wrangler.jsonc`, replacing step 13's, so step 14 never uses step 13's databases. The Workflow needs nothing created first: deploying creates it.

### Neon: a new project, `learn-mcp-3`

**Why a new project:** `learn-mcp-2` already had 9 of the free plan's 10 branches, and step 14 needs two. Steps 11 to 13 are still waiting for their grades, so none of their branches may be deleted. `docs/costs-and-cleanup.md` ("The Neon branch limit") says: *"If you'd rather not delete anything, start a second Neon project … and create the remaining branches there."* So step 14 and the later steps use a new project. **Nothing was deleted.**

- **Project** `learn-mcp-3` (`wild-smoke-96825938`): AWS Europe Central 1 (Frankfurt), Postgres 18, the same region and version as `learn-mcp-2` (18.7, checked). I created it in the Neon Console after the learner signed in.

| Branch | From | Endpoint | Used by |
| --- | --- | --- | --- |
| `production` (`br-frosty-lake-bghp4o1x`) | (the project's default branch) | | Nothing; left empty |
| `step-14` (`br-calm-cell-bgj7bm19`) | `production` | `ep-dry-bonus-bghva0yu` | **Production** (`.dev.vars.step-14`) |
| `step-14-dev` (`br-weathered-bar-bgvly6lg`) | `step-14` | `ep-misty-star-bgkgdjih` | **Development** and the tests (`.dev.vars`) |

- Both branches have **Auto-delete: Never**. The console's default is "After 1 day", so I changed it.
- **A new project can't branch from step 13's data**, so `step-14` was built from nothing:
  1. `CREATE DATABASE tenant_dedicated_1`, as `neondb_owner`.
  2. `migrate.ts --all`: **14 applied** in `neondb` and 14 in `tenant_dedicated_1`, from `0001_staging_flat_sales` to `0014_sales_reports`. Migration 0005 loads the demo company `org_demo` (167 orders) into both.
  3. `app-role.ts`: logged in as `stockroom_app`; superuser false, bypasses row-level security false.
- `step-14-dev` was branched from `step-14` after that, so it inherited everything (`migrate --all`: 0 applied, 14 already applied). `app-role.ts` gave it its own `stockroom_app` password, and the login check passes.
- **Connection strings:** the owner's password was read once from the console's connection dialog, with pooling off for the direct host. A script wrote it straight into `.dev.vars.step-14`, and `.dev.vars` was built from that file with only the host swapped (a branch inherits its parent's passwords). New random `APP_ROLE_PASSWORD`s (one per branch) and a new local `BETTER_AUTH_SECRET` were generated. Nothing secret was printed, and both env files are git-ignored (`git check-ignore`).
- **What isn't there yet:** companies from earlier steps (Alice, Bob) and their policy passages. Step 14 has its own D1, so people sign up again when it's deployed, and each company's data is seeded then, as in steps 12 and 13.
- **From now on:** later steps make their branches in `learn-mcp-3` (`step-15` from `step-14`, and so on). `learn-mcp-2` keeps steps 11 to 13 until they are graded.

### Tests (2026-12-04)

**`npm test` on `step-14-dev`: 446 of 446 passed, in 33 files** (706 s). That's the same count as step 13's last full run. The new project's fresh branch, with only the migrations' demo data, is enough for every test, because each test makes its own companies.

**Prompt 1 is done.** Not started yet, on purpose: the Tasks extension itself (prompts 2 to 5).

## Prompt 2: the Tasks extension and the plan (2026-12-04)

### What I read

- The extension overview (https://modelcontextprotocol.io/extensions/tasks/overview), the normative spec `specification/2026-07-28/tasks.md` and `schema.ts` in https://github.com/modelcontextprotocol/ext-tasks, and the client matrix (https://modelcontextprotocol.io/extensions/client-matrix).
- What our SDK (`@modelcontextprotocol/server` 2.4.0) ships: the task schemas (`GetTaskRequestSchema`, `CancelTaskRequestSchema`, `CreateTaskResult`, `TaskStatusNotificationParams`) and a `setRequestHandler(method, { params, result }, handler)` for extension methods, but **no task store and no ready `tasks/*` handlers**. So the server registers `tasks/get`, `tasks/update` and `tasks/cancel` itself. Its schema map still lists the older `tasks/result` and `tasks/list`, which the 2026-07-28 extension removed: we don't use them.

### The task lifecycle (2026-07-28)

- **Identifier:** `io.modelcontextprotocol/tasks`. There is no `initialize` handshake, so it is negotiated **per request**: the client puts `"io.modelcontextprotocol/clientCapabilities": { "extensions": { "io.modelcontextprotocol/tasks": {} } }` in each request's `_meta`, and the server lists the extension in its `server/discover` capabilities. The server must never return a task to a request that didn't declare it.
- **Who decides:** the server alone. Tools declare nothing (there is no `taskSupport` field in this version). On a `tools/call` from a declaring client, the server may answer at once with a `CreateTaskResult`: `resultType: "task"`, `taskId`, `status`, `statusMessage`, `createdAt`, `lastUpdatedAt`, `ttlMs`, `pollIntervalMs`. The task must already exist durably when that answer is sent.
- **Statuses:** `working` ⇄ `input_required`, and from either one to a terminal status: `completed` (carries the tool's `result`, also for a result with `isError: true`), `failed` (only for a JSON-RPC error) or `cancelled`.
- **Methods:**
  - `tasks/get {taskId}` returns the task, with `result` inlined once `completed` (there is no `tasks/result`).
  - `tasks/update {taskId, inputResponses}` answers the `inputRequests` (for example an `elicitation/create` form) that an `input_required` task lists. Keys are never reused.
  - `tasks/cancel {taskId}` is cooperative; the task may still end another way.
  - There is **no `tasks/list`**, on purpose, so nobody can list someone else's task IDs. An unknown or expired ID gives `-32602`.
- **Progress:** no progress notifications on tasks. Progress goes in `statusMessage`, and the client polls at `pollIntervalMs`. Status notifications (`notifications/tasks` through `subscriptions/listen`) are optional, and we leave them out.
- **Security:** task IDs must be unguessable, and every task request must be authenticated and authorized for that task. *"A task is not a higher-trust channel"*: an elicitation inside a task gets the same trust rules as any other.

### Client support (checked today)

The Tasks column of the client matrix is empty for every client, Claude and ChatGPT included, and the page shows no dates. So I treat Tasks as **not yet supported** in claude.ai, Claude Desktop and ChatGPT. That is why the fallback matters: these clients will use `start_sales_report` and `get_report_status`. The task path will be tested with a script (and the MCP Inspector if it supports the extension), and in each client in prompt 6 to see what they really do.

**Correction (2026-12-08), from testing in both clients:** the matrix was out of date. **claude.ai does support MCP Tasks**: `generate_sales_report` came back as a task, claude.ai followed it with `tasks/get`, showed the `input_required` form and answered it with `tasks/update` (see "Claude (claude.ai, Bob)" below). **ChatGPT does not**: it got the ordinary result and the two-call confirmation (see "ChatGPT (Alice)" below). So the fallback is still needed, for ChatGPT.

### The plan

1. **A new tool, `generate_sales_report(year)`**, beside step 13's tools. It runs the same `startOrFindReport` as `start_sales_report` and creates the same Workflow run.
   - **Client declared Tasks:** it returns a `CreateTaskResult` at once.
   - **Client didn't:** it returns an ordinary result with the `report_id` and a hint to check `get_report_status`. Nothing breaks.
2. **Task handle = report ID = Workflow instance ID.** Step 13 already makes it with `crypto.randomUUID()` (122 random bits, unguessable). No new task table: the report row in Neon (under row-level security) is the task's record, and the Workflow run is its engine.
3. **Status mapping**, from the report row plus the run's `status()`, which is the same logic as `get_report_status`:

   | Report row (run status) | Task status | Notes |
   | --- | --- | --- |
   | `building`, `waiting_for_year_end` | `working` | `statusMessage` names the current step |
   | `awaiting_approval` | `working` | "waiting for an admin's approve_report"; step 13's approval rules stay as they are |
   | (prompt 4) waiting for the more-than-a-year confirmation | `input_required` | `inputRequests` holds one `elicitation/create` form |
   | `published` | `completed` | `result` = the same summary `get_report_status` gives |
   | `refused`, `expired`, `failed` | `completed`, `isError: true` | a tool-level error with the reason; not `failed`, which is only for JSON-RPC errors |
   | run `terminated` after a `tasks/cancel` | `cancelled` | a new `cancelled` report status (migration 0015) |

4. **`tasks/get`** goes through the same bearer-token check and tenant resolution as `/mcp`, then reads the row inside `inTenant`. A row from another company is invisible under row-level security, so it gives the same `-32602` as an ID that doesn't exist, and the caller can't tell the two apart.
5. **`tasks/cancel`** follows the same lookup. The starter or an owner or admin of the company may cancel. It calls `instance.terminate()` and marks the row `cancelled`.
6. **`tasks/update`** (prompt 4) must come from the same company *and* the same user who started the task. The user's membership is re-checked in the database at that moment; a removed user's task is cancelled with a clear reason. The answer reaches the Workflow with `sendEvent`, waking its `step.waitForEvent`.
7. **The task's settings:** `ttlMs` is 8 days (7 days of approval wait plus a margin) and `pollIntervalMs` is 5000. The server lists `io.modelcontextprotocol/tasks: {}` in `server/discover`.
8. **The fallback stays unchanged:** `start_sales_report`, `get_report_status` and `approve_report` keep working, and their tests keep passing. A report started either way can be read either way.

**Prompt 2 is done.** Waiting for the learner's go-ahead before prompt 3.

## Prompt 3: generate_sales_report as a task (2026-12-04)

### What changed

- **`src/report-tools.ts`**
  - **New tool `generate_sales_report(year)`.** It shares one `startReport` helper with `start_sales_report`: the same `startOrFindReport`, the same `workflow.create({ id: reportId, … })` and the same errors.
    - **The request declared `io.modelcontextprotocol/tasks`** in `_meta["io.modelcontextprotocol/clientCapabilities"].extensions`: it answers at once with a `CreateTaskResult`. The fields are `resultType: "task"`, `taskId` (= report ID = Workflow instance ID), `status: "working"`, `statusMessage`, `createdAt`, `lastUpdatedAt`, `ttlMs` (8 days) and `pollIntervalMs` (5000). The row and the run exist before the handle is sent, so the task is durable first.
    - **It didn't:** the step 13 answer, `{ report_id, year, status, existing }`, with a hint to use `get_report_status`. A task is never returned to a request that didn't declare the extension.
    - A second call for the same year gets the report already going, so it is the same task.
  - **`tasks/get`**, registered with `setRequestHandler("tasks/get", { params, result }, …)`.
    - It reads the row with `findReport` inside `inTenant` (row-level security), and only then asks for the run's status.
    - It maps them with the table from prompt 2 (`taskFor`):
      - `building`, `waiting_for_year_end` and `awaiting_approval` → `working`, with the current step and what it waits for in `statusMessage`.
      - `published` → `completed`, and `result` is exactly what `get_report_status` answers (both use the new `reportView` helper).
      - `refused`, `expired`, `failed`, or a run that stopped before saving → `completed` with `isError: true`. Never `failed`.
    - An unknown ID, an ID that isn't a UUID, and another company's ID all get the same `-32602 "Failed to retrieve task: Task not found"`.
    - A request without the extension gets `-32021`, with `requiredCapabilities` naming it (the spec requires this).
    - A database error gets `-32603` with our own words; the details go only to the log.
  - **`get_report_status`** now builds its answer with `reportView`. The output is unchanged, and its tests pass as before.
- **`src/server.ts`** calls `registerReportTasks` beside `registerReportTools`. `tasks/get` comes in on `/mcp` like every other request, so it goes through the same token check and `resolveTenant`, on a server built for that tenant.
- **`src/reports.ts`:** `findReport` also returns `createdAt` and `updatedAt`, which become the task's timestamps. No new table and no migration.

### What I found in the SDK (`@modelcontextprotocol/server` 2.4.0)

- **Advertising the extension works.** `server.server.registerCapabilities({ extensions: { "io.modelcontextprotocol/tasks": {} } })` is the same call `SkillsExtension` makes, and `server/discover` shows the extension beside skills (tested).
- **`tools/call` passes `resultType: "task"` through.** The 2026 encoder allows a non-`complete` `resultType` on `tools/call`, and its result schema is loose, so the task fields reach the client. The SDK adds an empty `content: []`, which is harmless. Its TypeScript types only know `CallToolResult`, so the handle is cast once, with a comment.
- **The SDK's task schemas are the old 2025-11-25 shapes** (`ttl`, `pollInterval`, a nested `task`), marked deprecated. So the 2026-07-28 shapes are our own Zod schemas: `getTaskResultSchema` and `createTaskResultSchema`. I checked them against `schema/2026-07-28/schema.ts` in `ext-tasks`. Both answers are parsed with them before they are sent.
- **No `outputSchema` on `generate_sales_report`.** When a tool has an `outputSchema`, McpServer refuses any non-error result without `structuredContent`, and a task handle has none. `test/tools.test.ts` now allows exactly this one tool without an output schema and says why. Its structured answers still follow `startedSchema` (fallback) and `statusSchema` (the completed result).
- **The HTTP transport requires `Mcp-Name: <taskId>` on `tasks/get`**, the same way it requires the tool name on `tools/call`. A client must send it.
- **The `_meta` envelope** (`ctx.mcpReq.envelope`) is typed as an empty object. The client capabilities are read through a small Zod schema (`declaredTasks`) instead of a cast.

### Tests

- **New file `test/report-tasks.test.ts`, 18 tests.**
  - **Offline:**
    - discover lists the extension
    - `-32021` with HTTP 400 when the request didn't declare Tasks
    - `-32602` for a non-UUID ID
    - the full status mapping for every status, including a stopped run
  - **With the database:**
    - no Tasks → the ordinary answer, which `get_report_status` can follow
    - with Tasks → a handle at once, its row saved, and the same task for the same year
    - `tasks/get` polled until it waits for approval, and `get_report_status` agrees
    - `approve_report`, then `completed` with exactly `get_report_status`'s answer
    - an ended report → `completed` with `isError`
    - another company's task ID → exactly the same `-32602` as an unknown ID
- **Updated tests:** `generate_sales_report` was added to the tool list (`tools.test.ts`), the rate-limited writes (`rate-limit.test.ts`, now thirteen) and both tenant matrices (`tenant-matrix.test.ts` and `tests/tenancy/data.test.ts`). The `mcpRequest` helper can now declare client capabilities.
- **`npm run typecheck`:** passes.
- **`npm test` on `step-14-dev`: 464 of 464 passed, in 34 files** (737 s). That is 446 + 18.
- **Log lines, not failures:** the run printed a few `uncaught exception` lines from the local Workflow engine (`Engine was never started`, `instance.not_found`). These come from asking for a run that was never created, which `runStatusOf` handles by answering `unknown`.

### Still open

- Prompts 4 to 6, as planned:
  - `input_required` and `tasks/update`
  - `tasks/cancel`, the `cancelled` status and migration 0015
  - the widget
  - the deploy and the client tests
- **`ttlMs` is a fixed 8 days.** A report started in early December for the year still running waits until 1 January, which can be more than 8 days before it is even built. The spec lets `ttlMs` change over a task's life, so a later prompt could count it from the year-end. Nothing deletes the row either way.
- **`pollIntervalMs` is 5000 in every status**, including while a report waits days for an admin. It could be longer while waiting. I kept the planned value for now.

**Prompt 3 is done.** Nothing is committed or deployed.

## Prompt 4: progress, input_required, cancellation (2026-12-04)

### A decision first: what "more than a year of orders" means

A report covered exactly one calendar year, so the prompt's condition could never be true. I asked, and the learner chose a `years` parameter: `generate_sales_report(year, years = 1..3)` covers `year` and the years after it. A report of more than one year needs the starter's confirmation first. `start_sales_report` stays a one-year tool, unchanged.

### What changed

- **Migration `0015_report_tasks.sql`** (applied to `step-14-dev` only: `neondb` and `tenant_dedicated_1`):
  - new columns `years` (1 to 3, default 1) and `planned_orders`
  - two new statuses, `awaiting_confirmation` and `cancelled`
  - a cancelled report must have a reason
  - nothing already saved changes
  - **Not yet on the production branch `step-14`:** run `migrate.ts --all` with `.dev.vars.step-14` before the prompt 6 deploy.
- **The Workflow** (`src/report-workflow.ts`):
  - **New step "count orders":** it counts what the run will read and records it.
  - **Progress:** each page step now writes `reading orders, page 2 of about 4`, which `tasks/get` shows in `statusMessage`.
  - **A report of more than one year:** the row moves to `awaiting_confirmation`, and the run waits with `step.waitForEvent("wait for confirmation")` for up to 7 days. With no answer it ends as `expired`.
  - **"check the confirmation" acts on the answer only if all of these hold:**
    1. it came from the person who started the report
    2. they are still a member, re-read in D1 at that moment
    3. they said yes

    Otherwise the report ends as `cancelled`, with a reason. A starter removed while it waited gets the reason "the person who started it is no longer a member of the company, so their confirmation can't be acted on".
  - The pages read the whole date range. The months are counted by year and month, so a two-year report has 24 months. Reports saved by step 13 (no `years`) are still read correctly.
- **`tasks/get`:**
  - `awaiting_confirmation` → `input_required`, with one `elicitation/create` form under the key `confirm-size`. The form states the size (years, orders, pages) and asks for a boolean `confirm` (changed after the claude.ai test to a required yes/no choice; see "Claude" below). A task asks this at most once, so the key is never reused.
  - `cancelled` → `cancelled`, with the reason in `statusMessage`.
  - A `completed` result now also carries the saved report itself: every month and the top 10 products and customers, beside `get_report_status`'s answer.
- **`tasks/update`:**
  - **Who may answer:** only the person who started the report. Another member gets `-32602` "only the person who started this report…", and another company gets "Task not found".
  - **Membership:** it is re-read for this request by `resolveTenant`, so a removed user gets HTTP 403 before any handler runs.
  - **What counts as yes:** only `accept` with `confirm: true`. `decline`, `cancel` or `false` cancel the report.
  - **An answer to a question that isn't outstanding** is ignored with an empty ack (the spec's rule).
  - **SDK finding:** the SDK lifts `inputResponses` off the wire into `ctx.mcpReq.inputResponses`, so it isn't in `params`.
- **`tasks/cancel`:**
  - **Who may cancel:** the starter or a company admin.
  - **What it does:** `instance.terminate()`, then the row becomes `cancelled`, with "cancelled by the person who started it" or "…by a company admin".
  - **A finished report:** just an ack (cancellation is cooperative in the spec).
  - **If terminate fails:** the row is still marked cancelled. Every write the run makes moves only an unfinished row, so it can't publish afterwards.
- **All three task methods:**
  - `-32021` if the request didn't declare Tasks.
  - The same `-32602` for an unknown ID or another company's ID.
  - An empty ack (`resultType: "complete"`) from `tasks/update` and `tasks/cancel`.
- **`generate_sales_report`:**
  - It takes `years` and `confirm`. The duplicate check now matches `year` and `years`.
  - **When it asks through the task:** a report of more than one year asks through the task only if the request declared Tasks **and** form elicitation. The spec says never to send an input request the client can't answer.
  - **Any other client gets the two-call fallback:** the first call counts the orders, starts nothing, and returns `needs_confirmation`. The second call with `confirm: true` starts a run that doesn't ask again.
- **`get_report_status`:**
  - It now shows `years`, `planned_orders` and the two new statuses.
  - For `awaiting_confirmation`, it says what the report waits for.
  - A best month in a multi-year report names its year, for example "March 2024".

### Tests

- **`test/report-tasks.test.ts`: now 31 tests** (13 new).
  - **Offline:**
    - `-32021` for `tasks/update` and `tasks/cancel` too
    - `awaiting_confirmation` maps to `input_required` with a form that states the size
    - `cancelled` maps to `cancelled`
    - the completed result carries the saved report
  - **With the database:**
    - the two-call fallback starts nothing until `confirm: true`
    - Tasks without forms gets the fallback too
    - a two-year task reaches `input_required` with the right order count
    - the answer is refused from another company and from another member
    - a stray key is ignored
    - after "yes", the run reads 24 months and waits for approval
    - cancel is refused from another company and from a member who didn't start it
    - **cancel terminates the Workflow run** (`status()` is `terminated`), and the task, `get_report_status` and `approve_report` all agree
    - "no" cancels the task
    - **the checklist's authority test:** the starter is removed while the task waits in `input_required`, her answer then arrives, and the task is cancelled, not continued, with nothing saved. Her own `tasks/update` afterwards gets 403.
- **`test/reports.test.ts`:** the `mergePages` expectations now include each month's `year`.
- **`npm run typecheck`:** passes.
- **`npm test` on `step-14-dev`: 477 of 477 passed, in 34 files** (772 s). That is 464 + 13.
- **Same log lines as prompt 3:** the local Workflow engine prints a few `uncaught exception` lines, now also "User called terminate" from the cancel test and a timeout from the approval-expiry test. None of them is a failure.
- **After that run** I added the two new statuses to `get_report_status`'s description. No test reads that text. `npm run typecheck` passes after the change.

### Still open

- **Production database:** migration 0015 must go on the `step-14` branch before the deploy (prompt 6).
- **No cancel tool for clients without Tasks.** Claude and ChatGPT can't cancel a report yet, because only `tasks/cancel` cancels. The prompt didn't ask for a tool, but one could be added if the clients need it.
- **A starter removed while the task waits, who never answers:** the task stays `input_required` until the 7-day timeout (`expired`). It is cancelled at once only if an answer arrives. An admin can cancel it with `tasks/cancel`.
- **`tasks/get` returns the form even if that request didn't declare elicitation.** The task only reaches `input_required` when the request that started it declared form elicitation, but `tasks/get` doesn't check again.
- From prompt 3, still open: the fixed `ttlMs` and `pollIntervalMs`.
- **Next:** prompt 5 (the TaskStatus widget) and prompt 6 (tests, deploy and the client test plan).

**Prompt 4 is done.** Nothing is committed or deployed.

## Prompt 5: the TaskStatus widget (2026-12-04)

### Why a widget on `get_report_status`

Claude and ChatGPT don't follow MCP tasks yet (see prompt 2's client support), but they do show MCP Apps widgets. So the progress screen hangs on the tool they *can* call, `get_report_status`. It reads the same row that `tasks/get` turns into a task, so a client that speaks Tasks and one that doesn't see the same report.

### What changed

- **`widgets/task-status/`** (new, React, built into `dist/widgets/task-status.html`):
  - **While the report builds:** a status badge in words, a progress bar read from the run's own line ("reading orders, page 2 of about 4"), the order count, and the stages (Started, Counted the orders, Read the orders, Saved, Approved and published).
  - **It updates itself:** every 5 seconds it calls `get_report_status` again *through the host* (`app.callServerTool`), the same tool and the same tenant checks as when the model calls it. It stops after 120 checks (10 minutes), on an error, or when the report leaves `building`. After that a "Check again" button does the same.
  - **Once the report is saved:** the totals (revenue, orders, units, best month), revenue by month as columns with a caption that says the same in words, and the top products and top customers.
  - **When it ended badly** (refused, expired, failed, cancelled, or a run that stopped): a "Cancelled" or "Stopped" badge and the reason.
  - **It only displays.** It holds no token, changes nothing, and leaves approving and cancelling to the model and the user.
- **`src/report-tools.ts`:**
  - `get_report_status` is now registered with `registerAppTool` and points at `ui://stockroom/task-status.html`. Its title says "progress screen". Its description says when to use it, with quoted examples, and names `start_sales_report`, `generate_sales_report`, `approve_report` and `get_sales_summary` for the other cases.
  - The report summary now carries `months` (label, orders, revenue), for the columns. With more than one year the labels name the year ("Jan 2025").
- **`src/widgets.ts`:** the `taskStatus` entry (name "Report progress").
- **`widgets/_preview/host.ts`:** a `task-status` sample for the local preview. Each check moves it on a page. After 4 pages it is waiting for approval, with 24 months. `&end=cancelled` shows a cancelled report.
- **Checked by eye in the local preview, light and dark:** progress page 1 of 4, then by itself to "Waiting for approval" with the full report, the polling stopped, and the cancelled state shows the reason.

### Tests

- **`test/widgets.test.ts`:** `get_report_status` → `taskStatus` is in the linked widgets. It must have `_meta.ui.resourceUri`, be an MCP Apps resource, be one self-contained HTML file, and be the same file for every company. There are now exactly four widget resources.
- **`test/widget-routing.test.ts`:**
  - `get_report_status` is a tool with a screen: the description names the progress screen and sends the model to the four other tools.
  - A fixed report (`3f2b8c1e-0000-4000-8000-000000000014`, 2024 to 2025, building) is saved in the test company, so the prompts can name it.
  - Called for real, those prompts return that report.
- **`evals/widgets.json`:** four `get_report_status` / `taskStatus` prompts (how far along, is it done, show the finished report, keep an eye on it).
- **`npm run typecheck`:** passes. The two widget test files: 91 of 91 passed.
- **`npm test` on `step-14-dev`: 493 of 493 passed, in 34 files** (781 s). That is 477 + 16. The local Workflow engine again prints `uncaught exception` lines ("instance.not_found" for the fixed report, which has no run). `runStatusOf` catches them, and none is a failure.

### Still open

- **Production database:** migration 0015 must go on the `step-14` branch before the deploy (prompt 6).
- **No cancel tool for clients without Tasks** (from prompt 4). The widget doesn't cancel either. It only displays.
- **`tasks/get` returns the form without checking elicitation again**, and **the fixed `ttlMs` and `pollIntervalMs`** (from prompts 3 and 4).
- **Whether Claude and ChatGPT pick `get_report_status` for these prompts** is checked by hand in prompt 6.
- **Next:** prompt 6 (tests, deploy and the client test plan).

**Prompt 5 is done.** Nothing is committed or deployed.

## Prompt 6: the tests, the deploy and the client test plan (2026-12-04)

### The two tests the prompt asks for

Both were written in prompt 4 and pass in the 493-test run above (`test/report-tasks.test.ts`):

- **"tells another company the task doesn't exist, exactly as for an unknown id"**: `tasks/get` with another company's task id gets the same `-32602` "Task not found" as a made-up id, so it doesn't even confirm that the task exists. "takes the answer only from the person who started it, in the same company" and "refuses tasks/cancel from another company, and from a member who didn't start it" do the same for `tasks/update` and `tasks/cancel`; the second also checks that the task is still `working` after the refused cancels.
- **"cancels a task: the Workflow run is terminated and the task says cancelled"**: after `tasks/cancel`, the run's `status()` is `terminated`, the row is `cancelled`, and `tasks/get`, `get_report_status` and `approve_report` all say so.

### The deploy

- **Migration 0015 on production:** `node --env-file=.dev.vars.step-14 scripts/migrate.ts --all` applied `0015_report_tasks.sql` to the `step-14` branch (`ep-dry-bonus`), in `neondb` and in `tenant_dedicated_1`. Result: 1 applied, 14 already applied, in both databases.
- **`npm run deploy`:** this built the 4 widgets (`task-status.html` is 454 KB) and deployed `learn-mcp-step-14`, version `54f3839f`. It has the same bindings as before, and the Workflow is `learn-mcp-step-14-generate-sales-report`.
- **The first check failed:** every request got Cloudflare's error 1101 (the Worker threw), because the Worker had **no secrets**. `BETTER_AUTH_SECRET` had only been in the local `.dev.vars`. I generated a new random secret for production, piped it straight into `wrangler secret put BETTER_AUTH_SECRET` without printing it, and it is not the local one. It is the only secret the code reads; the databases are reached through Hyperdrive.
- **The checks after that:**
  - `POST /mcp` without a token: **401**, with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
  - The protected-resource metadata names the auth server `/api/auth`.
  - `/.well-known/oauth-authorization-server/api/auth` (with `client_id_metadata_document_supported: true`), `/api/auth/.well-known/openid-configuration` and `/api/auth/ok` all answer 200.

### Test plan: starting, watching, cancelling and retrieving a report in each client

**Client support first.** The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) (checked in prompt 2) shows **no Tasks support in Claude or ChatGPT** yet. (Testing later showed claude.ai does support Tasks and ChatGPT doesn't; see the correction in prompt 2.) So in both clients the report runs through the fallback:
- `generate_sales_report` (or `start_sales_report`) answers at once with a `report_id`, not a task.
- A report of more than one year uses the two-call confirmation.
- The TaskStatus widget on `get_report_status` does the watching.

The task path itself (`tasks/get`, `input_required`, `tasks/update`, `tasks/cancel`) is proven by the automated tests above.

**Setup (as in step 13):**
1. Add the connector `step-14-tasks` with the URL above: in claude.ai as Bob, and in ChatGPT Plugins as Alice.
2. Each person signs up afresh, because step 14 has its own D1.
3. Find each company id: `npx wrangler d1 execute AUTH_DB --remote --command "SELECT id, name FROM organization"`.
4. Copy the demo data into each company **on production**: `node --env-file=.dev.vars.step-14 scripts/seed.ts <company id>`. Note that `npm run db:seed` uses `.dev.vars`, which is the dev branch. The demo data is 167 orders, all in 2025.
5. Optionally, put Bob on the dedicated tier, as in step 13.

Each prompt names **step-14-tasks**, so no older connector answers.

| # | What | Prompt | Expected |
| --- | --- | --- | --- |
| T1 | Start | "Using step-14-tasks, generate the 2025 sales report." | `generate_sales_report {year: 2025}` answers **at once** with a `report_id`, status `building` |
| T2 | Watch | "Show me how that report is getting on." | `get_report_status` shows the **TaskStatus widget**. It moves by itself (page 1 of about 2, then 2 of 2) to **Waiting for approval**, then shows the totals (167 orders), the monthly columns and the top lists, and stops updating |
| T3 | Confirm a big one | "Generate a two-year sales report for 2024 and 2025." | `generate_sales_report {year: 2024, years: 2}` starts **nothing** and answers `needs_confirmation` with the order count (167). The model should ask you. After "yes": the same call with `confirm: true` returns a `report_id` |
| T4 | Watch it | "Show me its progress." | The widget says "Sales report 2024 to 2025" and ends at Waiting for approval, with **24** monthly columns (2024's are empty) |
| T5 | Retrieve | "Approve the 2025 report, then show me the finished report." | `approve_report` (the client asks first, because it writes), then `get_report_status`: the widget badge says **Published**, with the full report |
| T6 | Cancel | "Cancel the 2024 to 2025 report." | The client asks first (`cancel_sales_report` is destructive), then cancels it: the run is terminated, and `get_report_status`'s widget shows **Cancelled** with "cancelled by the person who started it". A second cancel changes nothing |
| T7 | Another company | Alice, in ChatGPT: "Check report <Bob's report_id>." | "No report … in this company": Alice's company never sees Bob's report |

**In the Cloudflare dashboard:**
- Go to **Workers → Workflows → `learn-mcp-step-14-generate-sales-report`**.
- T3's instance shows the new step `count orders`, and then (because `confirm: true` was sent) no `wait for confirmation` step.
- From the terminal: `npx wrangler workflows instances list learn-mcp-step-14-generate-sales-report`.

**Screenshots:**
- `claude.png` and `chatgpt.png`, each showing T1 to T5 (the widget building, then finished).
- Plus a line in this file for T6 that records the client support status.

### Still open

- **Run the test plan in Claude and ChatGPT.** You sign in yourself and take the screenshots. This is not done yet.
- **Cancel for clients without Tasks** (T6): the `cancel_sales_report` tool was added afterwards (see below).
- **The Reflection lines at the end of this file**, the commit and the `step-14-done` tag are yours to do.

## After prompt 6: a cancel tool for Claude and ChatGPT (2026-12-04)

I asked for this myself: Claude and ChatGPT don't send `tasks/cancel`, so without a tool they can't cancel a report (T6).

- **`cancel_sales_report {report_id}`** (`src/report-tools.ts`):
  - It is `tasks/cancel` as a tool, with the same rule: only the person who started the report or a company admin, and only while the report is unfinished.
  - It stops the Workflow run (`terminate()`) and marks the report `cancelled` with the reason.
  - It returns `{report_id, status, cancelled}`.
  - A published or already-ended report is left as it is (`cancelled: false`). Another company's report is "No report … in this company". A member who didn't start it gets "Forbidden (403)".
  - Annotations: `destructiveHint: true` (the run can't be resumed) and `idempotentHint: true`. The description tells the model to confirm with the user first.
- **One shared function:** `stopReport` and `cancelReason` are now used by both `tasks/cancel` and the tool, so the two can't drift apart.
- **`get_report_status`'s description** now names `cancel_sales_report`.
- **Tests:**
  - A new test in `test/report-tasks.test.ts`: another company's cancel finds nothing, a member is refused, the starter's cancel terminates the run, and a second cancel changes nothing.
  - The tool lists in `test/tools.test.ts` (now fourteen writes), `test/rate-limit.test.ts`, `test/tenant-matrix.test.ts` and `tests/tenancy/data.test.ts` include it. In the cross-tenant suite, the other company's report stays awaiting approval.
- **New T6 in the test plan:** "Cancel the 2024 to 2025 report." → the client asks first (destructive), then `cancel_sales_report`. `get_report_status`'s widget then shows **Cancelled** with the reason.

- **Checked:** the five changed test files passed (101 of 101), and typecheck passes. The full `npm test` was not run again after the cancel tool; its last full run was 493 of 493, before this change.
- **Deployed:** version `8859c97f`. `/mcp` without a token still answers 401.

### Hand-over (where to pick up)

- **Done:** prompts 1 to 6 and the cancel tool, all deployed at the live URL at the top of this file.
- **Next, by me:**
  1. Run the test plan (T1 to T7, in "Prompt 6") in claude.ai and in ChatGPT. Sign up afresh, then seed each company **on production** with `node --env-file=.dev.vars.step-14 scripts/seed.ts <company id>`.
  2. Save the screenshots as `claude.png` and `chatgpt.png`.
  3. Write the Reflection lines at the end of this file.
  4. Commit, tag `step-14-done` and push in GitHub Desktop.

## Claude (claude.ai, Bob), 2026-12-04

**Setup:**
- The connector `step-14-tasks` was added in claude.ai, with the URL at the top of this file. claude.ai found OAuth by itself and used its client metadata document (CIMD).
- Bob signed up afresh ("Bob's company", `RSJU0LAv…`, shared tier).
- `node --env-file=.dev.vars.step-14 scripts/seed.ts <id>` copied the demo data into his company on production: 167 orders, 333 order items.

**The big finding: claude.ai now supports MCP Tasks.** Prompt 2 recorded the opposite, from the client matrix. In practice:
- `generate_sales_report` came back as a **task**, and claude.ai followed it itself ("Checked a task").
- It surfaced `input_required` as "A background task has a question for you", behind an **Allow once** permission card, which I (Anila) clicked; Claude Code never approves a permission card.
- It sent the answer with `tasks/update`.

So in Claude the task path runs for real, not the fallback.

| # | What happened in claude.ai | Result |
| --- | --- | --- |
| T1 | "generate the 2025 sales report" → `generate_sales_report`, a task. claude.ai checked it with `tasks/get`. The run finished in 9 s (`awaiting_approval`, 167 orders) | **Pass** |
| T2 | "show me that report on its progress screen" → `get_report_status` with the **TaskStatus widget**: Waiting for approval, all stages ticked but the last, USD 24,889.74, 167 orders, 744 units, best month May, 12 monthly columns | **Pass** |
| T3, first try | "two-year report covering 2024 and 2025" → the task went to `input_required`, and claude.ai showed the form after Allow once. The report was then **cancelled: "the size wasn't confirmed"**. The form was a checkbox that started unticked (`default: false`), so submitting without ticking it sent "no" | **Bug in my form** |
| (fix) | The form is now one **required choice**, "Yes, build it" or "No, cancel it" (a string with `oneOf`), with no default. `tasks/update` also accepts `true` from a client that sends a boolean. A log line records only the answer's shape. The report-tasks tests passed (32 of 32). Deployed as version `7ab8d3d7` | |
| T3, again | The form showed "This sales report covers 2 years (2024 to 2025): 167 orders, read in 2 pages" with a required dropdown. I chose **Yes, build it**. The live log showed `action: 'accept', confirm: 'yes', confirmed: true`, and the report was built (`awaiting_approval`) | **Pass** |
| T4 | "show me the 2024 to 2025 report on its progress screen" → the widget showed "Sales report 2024 to 2025", **24 columns** (2024's empty), and best month **May 2025** | **Pass** |
| T5 | "approve the 2025 report … show me the finished report" → `approve_report`, then `get_report_status`. The first widget was drawn just before the run published. Checking again showed **Published**, with the totals, the months, and the top products and customers | **Pass** |
| T6 | "cancel the 2024 to 2025 report" → **`cancel_sales_report`**. The widget showed **Cancelled**, "cancelled by the person who started it". `wrangler workflows instances list` shows that run **🚫 Terminated** | **Pass** |
| T7 | Another company: this needs a second account, so it's left for ChatGPT (Alice). It is also covered by the cross-tenant suite and `report-tasks.test.ts` | ChatGPT |

**Notes:**
- claude.ai didn't ask before `cancel_sales_report` or `approve_report` in this chat, even though cancel is marked destructive. The tools' own rules (starter or admin) still applied.
- Screenshots:
  - `claude.png` is T1, T3's form, T4, T5 and T6 side by side.
  - The separate frames are in `screenshots/claude/`.
- **Still to do:**
  - ~~ChatGPT (T1 to T7 as Alice), and `chatgpt.png`.~~ Done on 2026-12-08, see below.
  - The Reflection lines, the commit and the tag.
- **Full `npm test` after the cancel tool and the form change: 494 of 494 passed, in 34 files** (805 s, on `step-14-dev`). That is 493 + 1, the cancel-tool test.

## ChatGPT (Alice), 2026-12-08

**Setup:**
- The connector `step-14-tasks` was added in ChatGPT Plugins (**Add → Add custom MCP server**), with the URL at the top of this file and OAuth. I (Anila) ticked the risk box, clicked Create and signed up as Alice myself.
- Alice signed up afresh ("Alice's company", `4Ij4IvKO…`, shared tier).
- `node --env-file=.dev.vars.step-14 scripts/seed.ts <id>` copied the demo data into her company on production: 167 orders, 333 order items.

**Client support: ChatGPT does not support MCP Tasks.** On the same request where claude.ai got a task, ChatGPT got the ordinary result, and the two-year report came back as `needs_confirmation` (the two-call fallback), not `input_required`. So in ChatGPT the report runs through the fallback: the `report_id`, the TaskStatus widget on `get_report_status`, and `cancel_sales_report`.

| # | What happened in ChatGPT | Result |
| --- | --- | --- |
| T1 | "generate the 2025 sales report" → `generate_sales_report` answered with a `report_id` (`af93ed9f…`), and ChatGPT opened `get_report_status` by itself: the widget showed **Waiting for approval**, 167 orders, USD 24,889.74 | **Pass** |
| T2 | "show me how that report is getting on" → `get_report_status`, the **TaskStatus widget**: saved, waiting for an admin, 744 units, best month May | **Pass** |
| T3 | "two-year sales report for 2024 and 2025" → **`needs_confirmation`**, nothing started: "Orders identified 167, 2 calendar years, The report has not started yet". After "Yes, build it." the call with `confirm: true` returned `9e805e8b…`, status **Building** | **Pass** (fallback) |
| T4 | "show me the progress of the 2024 to 2025 report" → the widget showed "Sales report 2024 to 2025", **24 columns** (2024's empty), best month **May 2025**, Waiting for approval | **Pass** |
| T5 | "approve the 2025 report, then show me the finished report" → ChatGPT asked first (**Allow ChatGPT to use step-14-tasks?**, "Approve and publish …"), I clicked Allow once. Then the widget badge said **Published**, with the totals, the months and the top lists | **Pass** |
| T6 | "cancel the 2024 to 2025 report" → ChatGPT asked first ("… this is an irreversible persistent cancellation"), I clicked Allow once. `cancel_sales_report` returned `cancelled`, and the widget showed **Cancelled**, "cancelled by the person who started it". `wrangler workflows instances describe` shows that run **🚫 Terminated** | **Pass** |
| T7 | Alice: "check report `efaa714b-38d0-4bb6-9ca3-7afd7225db3f`" (Bob's 2025 report) → **"Report not found: No report with this ID exists in your current company."** Alice's company never sees Bob's report | **Pass** |

**Notes:**
- Unlike claude.ai, ChatGPT asked before both writes (`approve_report` and `cancel_sales_report`), and its card used the tool's own description. So `destructiveHint` and `readOnlyHint: false` do reach the user there.
- Screenshots:
  - `chatgpt.png` is T1, T3's confirmation, T4, T5, T6 and T7 side by side.
  - The separate frames, including both Allow cards, are in `screenshots/chatgpt/`. Nothing private is in them (no sidebar, no email).

## Submission checklist (step 14)

- [ ] Fork synced with the bootcamp repo: on 2026-12-08 upstream has 2 new commits (`62e9a64` add student guide, `2ad72a4` add generative ui video). They don't touch step 14's README. The learner syncs in github.com (**Sync fork**) and pulls in GitHub Desktop
- [ ] All code in `step-14-tasks/` and pushed to the fork: the learner commits and pushes in GitHub Desktop
- [x] No secrets committed: `.dev.vars` and `.dev.vars.step-14` are git-ignored; only `.dev.vars.example` is committed
- [x] Deployed to the learner's own Cloudflare account; `/mcp` works (live URL at the top, version `7ab8d3d7`)
- [x] **Tenant isolation:** `tasks/get`, `tasks/update` and `tasks/cancel` give another company's task id the same `-32602` "Task not found" as an unknown id, and `cancel_sales_report` gives "No report … in this company" (`test/report-tasks.test.ts`, plus the cross-tenant suite). Live: T7 in ChatGPT
- [x] **Authority at run time:** "cancels, instead of continuing, a task whose starter was removed while it waited for the answer" (`test/report-tasks.test.ts`)
- [x] Works in claude.ai (Bob), with Tasks supported
- [x] Works in ChatGPT (Alice); Tasks not supported there, so the fallback runs, recorded above
- [x] `claude.png` and `chatgpt.png` in this folder, each showing a report started, checked until it finished, approved and cancelled
- [x] NOTES.md starts with the live `/mcp` URL
- [x] Reflection: three lines in the learner's own words (below)
- [ ] Tagged `step-14-done` and pushed: the learner does this in GitHub Desktop
- [ ] Submission form: filled once at the end (13 Dec 2026)

## Reflection

1. What I learned: I learned that MCP Tasks allow a tool call to return immediately with a task ID instead of a final answer. The client can then follow the task using `tasks/get`, answer a question using `tasks/update`, or stop it using `tasks/cancel`. The server alone decides when to return a task, and it only returns one to a client that declares support for the extension. Therefore, I kept a fallback for clients that do not support Tasks. I also learned that task IDs must be unguessable and that a task ID belonging to another company must appear exactly like an unknown task ID.
2. What was hard, and how I solved it: The confirmation form in claude.ai was the most difficult part. My first form used a checkbox that was unchecked by default, so submitting it sent "no" and cancelled the report. I changed it to a required single-choice option with "Yes, build it" or "No, cancel it" and no default selection. After this change, the form worked correctly. Another surprise was that the client matrix showed that no client supported Tasks, but during testing, I discovered that claude.ai supported them while ChatGPT did not. This taught me to test features in real clients instead of relying only on documentation.
3. What I'll learn next: Next, I want to learn about task status notifications through `subscriptions/listen` so that the client does not have to keep polling. I also want to explore how Events in Step 15 can notify users when a long-running report is finished.
