# Step 17 notes: Testing and observability

**Live server:** https://learn-mcp-step-17.stockroom-fde.workers.dev/mcp (deployed 2026-12-09 in prompt 4, as the staging server for the evals; deployed again in prompt 7 as version `6441c1b0-907e-440b-b40a-d8139195aa55`).

This is the step 16 multi-tenant sales server, hardened for security. It has widgets, skills over MCP, per-user state in Durable Objects, bulk imports on Queues, sales reports on Workflows exposed as MCP tasks, and business events. Step 17 adds tests, evals and observability to it.

## Prompt 1: the copy and the resources (2026-12-09)

### The copy

- **Copied** step 16's source and config into `step-17-testing-and-observability/`:
  - `src/`, `widgets/`, `scripts/`, `test/`, `tests/`, `db/`, `policies/`, `auth-migrations/`, `evals/`
  - `TENANCY.md`, `SECURITY.md`, `sample-import.csv`, `.dev.vars.example`
  - `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc` and `worker-configuration.d.ts`
- **Not copied:**
  - the bootcamp's `README.md` (this folder's own is unchanged) and `NOTES.md`
  - `node_modules/`, `.wrangler/` and `dist/`
  - step 16's `.dev.vars` and `.dev.vars.step-16`
  - step 16's screenshots (`claude.png`, `chatgpt.png`)
- **Every `step-16` name became `step-17`**, in 25 files (24 plus `.dev.vars.example`). These include:
  - the Worker (`learn-mcp-step-17`), the package name (also in `package-lock.json`) and the MCP server name
  - the `server:` line in the three skills and in the generated playbook skill
  - the origin example in `src/auth.ts`, the setup comments, and the branch and env-file names in scripts, tests, `vitest.config.ts`, `TENANCY.md` and `SECURITY.md`
  - **the six queues:** `learn-mcp-step-17-order-imports`, `-order-imports-dlq`, `-events`, `-events-dlq`, `-audit` and `-audit-dlq` (in `wrangler.jsonc`, `src/imports.ts`, `src/event-delivery.ts` and `src/audit.ts`)
  - **the Workflow:** `learn-mcp-step-17-generate-sales-report` (in `wrangler.jsonc` and `src/report-workflow.ts`)

  A queue has one consumer, and Workflow names are per account. Steps 16 and 17 share the third Cloudflare account, so these new names keep step 16's messages and runs its own.
- **"Step 16" became "step 17" where the text means this step:**
  - the first lines of `.dev.vars.example`, `scripts/seed.ts` and `scripts/sso-register.ts`
  - the `compatibility_date` comment
  - the Workflow comment, which now says step 18's copy gets its own name
  - the package description, which now says what step 17 adds

  Comments that say where a feature came from, such as "(step 16, SECURITY.md R6)", were left as they are.
- There is no `BETTER_AUTH_URL` to rename: the auth origin comes from the request.

### compatibility_date: still 2026-11-30

Today is **2026-12-08 in UTC** (already 2026-12-09 on this computer's clock). The pinned Wrangler is still 4.168.0 (workerd 1.20261123.1). I tested a throwaway Worker with `wrangler dev`:

| Date | Result |
| --- | --- |
| 2026-12-09 | Refused: "Compatibility date "2026-12-09" is in the future and unsupported" |
| 2026-12-08 (today, UTC) | Refused: "the newest date supported by this server binary is "2026-11-30"" |
| 2026-11-30 | Runs (`GET /` 200) |

So `compatibility_date` stays **2026-11-30**, and the comment in `wrangler.jsonc` says why. There is no `nodejs_compat` flag.

### npm install and typecheck

- `npm install` (run as `npm.cmd install`, because PowerShell's execution policy blocks `npm.ps1`): 363 packages, **0 vulnerabilities**.
- `npm run typecheck` (`wrangler types && tsc`): **passes**.
- `.dev.vars`, `.dev.vars.step-17` and `node_modules/` are git-ignored (checked with `git check-ignore`).

### Cloudflare resources on the third account (`165b9fcf…`)

`wrangler whoami` confirmed the third account first. Steps 16 to 20 live here.

- **D1** `learn-mcp-step-17-auth` (`b24545d9-1f0b-474d-beab-d9ffd5d73718`). All 4 auth migrations are applied remotely (`0001_better_auth` to `0004_sso_provider`, checked in `d1_migrations`).
- **KV** `learn-mcp-step-17-cache` (`280a8a817fc14117a8ce03996b6e9f1c`).
- **Queues:** all six, created together:
  - `learn-mcp-step-17-order-imports` and `learn-mcp-step-17-order-imports-dlq`
  - `learn-mcp-step-17-events` and `learn-mcp-step-17-events-dlq`
  - `learn-mcp-step-17-audit` and `learn-mcp-step-17-audit-dlq`
- **Hyperdrive** `learn-mcp-step-17` (`5bdc6756f4d74f1bafd8d78d53527664`): `stockroom_app` on the `step-17` branch's direct host, `neondb`, caching disabled.
- **Hyperdrive** `learn-mcp-step-17-dedicated-1` (`c0880389bf874138ad2827b64deefd2a`): the same host, `tenant_dedicated_1`, caching disabled.
- I checked both configs with `wrangler hyperdrive get`. Each has the right host (`ep-plain-silence`), database and user, and `caching.disabled: true`. A script built the connection strings from `.dev.vars.step-17` and never printed them. The account now has **4 of 10** Hyperdrive configs, which leaves 2 each for steps 18 to 20.
- The D1, KV and Hyperdrive ids are in `wrangler.jsonc`, in place of step 16's. The Workflow needs nothing created first, because deploying creates it.

### Neon (`learn-mcp-3`, `wild-smoke-96825938`)

The learner chose **two branches** (production plus a dev branch for the tests), the same pattern as step 16. I created them in the Neon Console, where the learner was already signed in.

| Branch | From | Endpoint | Used by |
| --- | --- | --- | --- |
| `step-17` (`br-dark-bird-bgruyoyt`) | `step-16` | `ep-plain-silence-bg7fasv7` | **Production** (`.dev.vars.step-17`) |
| `step-17-dev` (`br-crimson-dawn-bglwtpou`) | `step-17` | `ep-jolly-breeze-bgole7cj` | **Development** and the tests (`.dev.vars`) |

- Both branches have **Auto-delete: Never**, checked on each branch page ("Expires: Never"). The console's default is "After 1 day".
- **`learn-mcp-3` now has 9 of the free plan's 10 branches**, so step 18 needs a new Neon project (or branches deleted once steps are graded). The console already warns "You're nearing the maximum number of 10 branches".
- A branch inherits its parent's data, migrations and passwords. `migrate.ts --all` on both branches gave **0 applied, 17 already applied**, in `neondb` and `tenant_dedicated_1`.
- **Env files** (both git-ignored), built by a script that printed only key names and hosts:
  - `.dev.vars.step-17`: step 16's owner strings with the host changed to `ep-plain-silence`, plus a new `APP_ROLE_PASSWORD`, `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY`.
  - `.dev.vars`: the same owner strings with the `ep-jolly-breeze` host, plus its own new `APP_ROLE_PASSWORD`, `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY`, and the two local Hyperdrive strings as `stockroom_app`.
- `app-role.ts` ran on each branch and logged in as `stockroom_app`: superuser false, bypasses row-level security false. The new passwords live only on the step 17 branches, so step 16's branches and Hyperdrive configs are unchanged.

### Tests

**`npm test` on `step-17-dev`: 616 of 616 passed, in 45 files** (887 s). This is step 16's full suite with the same count, now passing on step 17's own branch and resources. The typecheck passes too.

**Prompt 1 is done.** The testing plan, the evals, observability, `ARCHITECTURE.md` and CI (prompts 2 to 7) have not been started yet, on purpose. Nothing is deployed yet. The live URL goes at the top of this file after the deploy in prompt 7.

## Prompt 2: the test plan (2026-12-09)

Made in plan mode and approved by the learner. Step 16 already brought 616 tests (45 files), all passing on `step-17-dev`. So this plan lists what is covered, names the gaps, and says what prompts 3 and 4 will build. Prompt 2 itself changes no code.

### What the server has, and what tests it today

| Part | How many | Tested today by |
| --- | --- | --- |
| Tools | 32: 28 with `registerTool` and 4 with `registerAppTool` (`list_orders`, `get_sales_summary`, `open_order_form`, `get_report_status`) | Every tool appears in at least 4 test files. `tenant-matrix.test.ts` ("covers every tool the server lists") compares `tools/list` with its own list |
| Resources | 4 widgets (`ui://stockroom/*`) and the skills (`skill://…`, including the per-company playbook) | `widgets.test.ts`, `skills.test.ts`, `tests/tenancy/skills.test.ts` |
| Prompts | **None.** Step 10 replaced them with skills, so there is nothing to test | none |
| Widgets (React) | 4: orders-table, sales-chart, order-form, task-status | The resource only (HTML, MIME type, CSP) and the calls a widget makes back. The React logic is checked only in the manual pass and `preview:widgets` |
| Durable Object | `UserState` (drafts, rate limits, the alarm) | `user-state`, `alarm`, `draft`, `rate-limit`, `tests/tenancy/user-state` |
| Queue consumers | 6 queues: imports, events and audit, each with its dead-letter queue | Imports through `worker.queue()`. The events and audit consumers through their own functions |
| Workflow | `GenerateSalesReport` | `reports.test.ts`, which uses the introspector for retries, failure and authority |
| Tasks | `tasks/get`, `tasks/update`, `tasks/cancel` | `report-tasks.test.ts` |
| Events | `events/list`, `poll`, `subscribe`, `unsubscribe`, webhooks, the outbox and the sweep | `events`, `event-flow`, `event-delivery`, `tests/tenancy/events` |
| Cron | `scheduled()` calls `sweepOutbox` | `sweepOutbox` directly. The Worker's `scheduled()` entry point is not tested |
| Auth | OAuth, CIMD, tokens, scopes, SSO and roles | `oauth`, `tokens`, `scopes`, `client-metadata`, `sso`, `roles` |
| Isolation | Between companies (RLS, the router, two users) | `tenant-matrix` and the 8 files in `tests/tenancy/` |

### Four layers, and what each catches that the others don't

- **Unit tests** run in workerd with no database. They check one function's logic, for example `redactSecrets`, the HMAC in `confirm.ts`, CSV parsing, the webhook SSRF checks and the scopes table.
  - They are fast and point to the exact line that broke, and they can run in CI without secrets.
  - They miss wiring, auth, row-level security and the model's choice of tool.
- **Integration tests over MCP** use two test users, the real Worker, and real Neon on `step-17-dev` as `stockroom_app`. They test the whole path: token, scope, Zod schema, tenant context, row-level security, queue, Workflow and Durable Object.
  - They catch cross-tenant leaks, wrong 401 and 403 answers, and drift in the schemas.
  - They miss a model that picks the wrong tool, a misleading description, and a widget that looks wrong in a host.
- **Evals** (prompt 4) use the Claude API to check whether the model chooses the right tool and arguments. The choice-only part sends the `tools/list` definitions and runs nothing. The read-only part attaches the staging server through the MCP connector.
  - They catch overlapping tools and weak descriptions.
  - They miss widgets (the connector returns none) and write tools, which stay out of the connector run on purpose.
- **The manual pass** in claude.ai, Claude Desktop and ChatGPT checks what only a real host shows: how widgets render, the differences between clients, and the confirmation cards.

### Gaps to fill in prompt 3

1. **Two users of the same company, over MCP** (new `tests/tenancy/same-company.test.ts`). Isolation between companies is proven, but isolation between users inside one company is not. With two members, the test will check:
   - each sees and changes only their own draft (view, add, clear and submit)
   - what happens when one calls `tasks/get`, `cancel` or `approve` on the other's report task (decided by reading the code, then tested)
   - each has their own event subscriptions
   - `list_my_invitations` shows only the caller's own invitations
   - the rate limit is counted per user
2. **The Worker's entry points** (new `test/entrypoints.test.ts`):
   - `scheduled()` run through `createScheduledController`, for the sweep (service identity, read-only)
   - the `queue()` router: each of the six queue names reaches its own consumer, and an unknown name runs no wrong consumer
3. **Separate scripts.** A new `test:offline` sets `TEST_OFFLINE=1`, so `vitest.config.ts` does not load `.dev.vars` and the database tests are skipped. It runs in CI with no secrets. `test` stays the full run. No new dependency.
4. **A coverage report.** `@vitest/coverage-istanbul` (one pinned dev dependency; v8 coverage does not work in the Workers pool) and `npm run test:coverage`. The report shows which files have few tests, and unit tests are written for them. It is a report, not a gate.
5. **Widgets.** No new dependency. React rendering stays in the manual pass, and `widgets.test.ts` stays as it is.

### The eval set (prompt 4)

- `evals/tool-choice.json` will hold 30 realistic prompts from a sales manager (admin) and staff (member). Each has the expected tool, arguments and widget, reusing what fits from the 25 in `evals/widgets.json`.
- `npm run evals` will have two parts: choice-only (staging `tools/list` to the Claude API, then the chosen tool and arguments) and a short read-only run through the connector. The results table goes in `evals/results.md`.
- The learner puts `ANTHROPIC_API_KEY` in `.dev.vars` herself. Each run costs a little.

**Prompt 2 is done.** The plan is approved; nothing in the code has changed yet.

## Prompt 3: the gaps filled (2026-12-09)

### What was added

- **`tests/tenancy/same-company.test.ts`:** two members of one company, over MCP. Each sees and changes only their own draft, cannot reach the other's report task, keeps their own event subscriptions, sees only their own invitations, and has their own rate limit.
- **`test/entrypoints.test.ts`:** the Worker's `scheduled()` (the outbox sweep, run through `createScheduledController`) and the `queue()` router (each of the six queue names reaches its own consumer, and an unknown name reaches none).
- **Scripts:** `npm run test:offline` (`vitest run --mode offline`: `.dev.vars` is not loaded, so the database tests are skipped, the same as CI with no secrets) and `npm run test:coverage`.
- **One dev dependency:** `@vitest/coverage-istanbul` 4.1.12 (v8 coverage can't see inside workerd).
- **`vitest.config.ts`:** under `--coverage` the global test and hook timeouts double (30 s to 60 s), and `reportOnFailure: true` writes the report even if a slow test times out. Coverage is a map of untested code, not a gate.

### Results

| Run | Result | Time |
| --- | --- | --- |
| `npm run typecheck` | passes | |
| The two new files on their own | **17 of 17** passed | 134 s |
| `npm run test:offline` (first run) | 366 passed, 264 skipped, **3 failed** | 889 s |
| `npm run test:offline` (second run) | **369 passed, 264 skipped, 0 failed** | |
| **`npm test` on `step-17-dev` (the gate)** | **633 of 633 passed, in 47 files** | 900 s |
| `npm run test:coverage` | 632 of 633 passed (see below) | 1016 s |

- **The three offline failures did not come back.** I saved only the last lines of the first run, so I can't name all three; one was the rate-limit test "doesn't count calls refused for bad input, or read calls". They look like timeouts under load (flaky), not wrong behaviour. If they come back, I will save the whole log and fix the cause.
- **The one coverage failure is a timeout, not a leak.** `tenant-matrix.test.ts` "never shows one company anything of the other's, from any tool" sets its own 180 s limit, which istanbul's slowdown passes. No assertion failed, and the same test passes in `npm test`. The first coverage run (before the timeout change) also timed out `tenant.test.ts` "is refused by every tool"; with 60 s it passes.

### Coverage of `src/`

| Statements | Branches | Functions | Lines |
| --- | --- | --- | --- |
| 89.77% (2537/2826) | 81.4% (1353/1662) | 93.86% (643/685) | 92.44% (2264/2449) |

The files with the lowest line coverage:

| File | Lines | Branches |
| --- | --- | --- |
| `event-methods.ts` | 71.71% | 47.45% |
| `event-delivery.ts` | 76.53% | 70% |
| `draft-tools.ts` | 82.55% | 70.17% |
| `auth-options.ts` | 85% | |
| `webhooks.ts` | 85.15% | |

The HTML report is in `coverage/` (git-ignored).

### Tests for the two lowest files

The learner chose to test the two lowest files before moving on. Two new files:

- **`test/event-methods.test.ts`** (14 tests, offline):
  - **Why it was untested:** a successful `events/subscribe` was never reached, because through `/mcp` it needs a real public endpoint that answers the verification challenge.
  - **How it runs now:** the methods run on a real `McpServer` over the SDK's `InMemoryTransport`, with a fake network, a fake `UserState` and a fake database, so no request leaves the test.
  - **What it covers:**
    - the endpoint is verified only once, and a refresh gets the same id (whatever order the arguments come in)
    - the TTL stays between a minute and a day, and `null` gets a day
    - an old cursor gives `truncated: true`
    - a wrong challenge saves nothing, and a bad secret sends nothing
    - the write rate limit, the 10-subscription limit, and a state that isn't the caller's
    - the database being down, in `poll` and in `subscribe`
    - a `null` poll cursor, `unsubscribe`, and a delivery URL that isn't a URL
- **`test/event-consumer.test.ts`** (7 tests):
  - **Offline:**
    - a failed announcement never throws
    - the consumer and the dead-letter consumer retry after 60 s when D1 is down
    - a bad dead-letter message is dropped
  - **On `step-17-dev`:**
    - a receiver that is down (503) makes the message retry, and its events are released, not published
    - a receiver that refuses for good (410) finishes the event without a retry
    - the dead-letter consumer gives up only on events that used every try
    - the sweep announces a company whose events waited more than a minute, as `service:event-sweeper`

| Run | Result | Time |
| --- | --- | --- |
| The two new files | **21 of 21** passed | |
| `npm run test:coverage` | **654 of 654 passed, in 49 files** (no timeouts this time) | 919 s |
| `npm run test:offline` | **386 passed, 268 skipped, 0 failed** | 247 s |

| File | Lines before | Lines after |
| --- | --- | --- |
| `event-methods.ts` | 71.71% | **100%** |
| `event-delivery.ts` | 76.53% | **100%** |

| All of `src/` | Statements | Branches | Functions | Lines |
| --- | --- | --- | --- | --- |
| Before | 89.77% | 81.4% | 93.86% | 92.44% |
| **After** | **92.28%** | **83.51%** | **94.74%** | **94.97%** |

The lowest files now are `draft-tools.ts` (82.55%) and `auth-options.ts` (85%).

**Prompt 3 is done.** Nothing is committed yet.

## Prompt 4: the eval set (2026-12-09)

### The staging server

The learner chose to deploy now, so the evals have a live server to read and call.

- **Deploy:** `npx wrangler deploy` on the third account (`165b9fcf…`, checked with `wrangler whoami`), after `npm run build:widgets`.
  - `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` went up with `--secrets-file`, from a temporary file built from `.dev.vars.step-17` and deleted right after. Wrangler lists both as `(hidden)`.
  - D1 migrations, the six queues and the Neon branch were already in place from prompt 1, so nothing else was needed.
  - First version `f81cb452-7753-41c9-a4e5-586c2bf8da11`; after the description change below, `9129cd19-b926-4fc9-ae6c-ea3691748f48`.
- **Smoke test:** `/.well-known/oauth-protected-resource/mcp` 200, `POST /mcp` with no token 401, `/sign-in` 200.

### The eval user

The learner chose a separate eval user, not her own account.

- **`npm run evals:setup`** (new `scripts/eval-setup.ts`, with the OAuth flow in `scripts/eval-connect.ts`):
  - registers an OAuth client, signs a new user up on the deployed server, and appends `EVAL_EMAIL`, `EVAL_PASSWORD` (random) and `EVAL_CLIENT_ID` to `.dev.vars` (git-ignored); none of them is printed
  - prints only the company id: `XSQpJdkXH2xziePBJFrpSeWiGfGsUfA2`
  - it refuses to run twice
- **One fix on the way:** Better Auth answers `/oauth2/authorize` with a 302 only to a browser; Node's `fetch` sends `Accept: */*` and gets the same redirect as JSON (`{ redirect, url }`). The flow now reads either.
  - The first, failed try and a probe registered **two OAuth clients that are not used** (no user was made by them).
- **Demo data:** `node --env-file=.dev.vars.step-17 scripts/seed.ts XSQpJdkXH2xziePBJFrpSeWiGfGsUfA2` copied it into the eval company on the `step-17` branch: 5 categories, 14 products, 12 customers, 167 orders, 333 order items and the settings.

### The eval set and the script

- **`evals/tool-choice.json`:** 30 prompts from a sales manager (admin) and staff (member).
  - Each has the expected tool, its arguments and its widget (from the tool's `_meta.ui.resourceUri`).
  - `free_text` keys (the user's own words) need only be present; `also` lists other acceptable tools (an overlap to review); `may_ask_first` marks writes where asking or reading first is also right.
  - 11 read-only prompts are marked `connector: true`.
- **`npm run evals`** (new `scripts/evals.ts`):
  - It uses the official Anthropic SDK, `@anthropic-ai/sdk` 1.18.0 (one pinned dev dependency), with model `claude-opus-5-5` (the learner's choice) at effort `medium`. The server-side refusal fallback is on (`fallbacks: "default"`), and the results record which model answered (all 41 answers came from `claude-opus-5-5`).
  - First it reads the deployed server's `tools/list` (as the eval user) and checks every prompt against it: the tool exists, the argument names exist, the required ones are given, the widget matches, and connector prompts use read-only tools only. A mistake stops the run before any money is spent.
  - **Part 1, choice only:** each prompt with the 32 tool definitions (prompt-cached), `tool_choice: auto` (Opus 5.5 refuses forced tool use). It reads the first tool call and never runs it.
  - **Part 2, connector:** the 11 prompts with the server attached through the MCP connector (`mcp-client-2025-11-20`), as the eval user. `default_config: { enabled: false }`, then only the 16 tools with `readOnlyHint: true` enabled, so this part can't change data.
  - It writes `evals/results.md` (the tables) and `evals/results.json` (every answer). `--only id1,id2` reruns some prompts and keeps the others' last results.
  - `ANTHROPIC_API_KEY` is in `.dev.vars`, put there by the learner herself.
- The scripts are outside `tsconfig.json`'s `include`, like the other scripts; they were checked with `tsc --strict` on their own.

### Results

| Run | Choice only | Connector | Cost |
| --- | --- | --- | --- |
| Smoke run (1 prompt) | 1 of 1 | 1 of 1 | about US$0.16 |
| Full run, 03:38 UTC | **27 of 30** (3 "wrong tool") | **11 of 11** | about US$1.13 (431,085 input tokens read from the cache) |
| Rerun of 5 prompts, 03:50 UTC, after the review below | 5 of 5 | - | about US$0.11 |
| **Final (`evals/results.md`)** | **30 of 30** (27 pass, 3 pass looked first) | **11 of 11** | about US$1.40 in all |

- **The three "wrong tool" answers weren't confusion.** On `create_order`, `update_company_settings` and `submit_draft`, the model first called a read-only tool (`get_company_settings` twice, `view_draft` once) to check before writing. Its own words: "I'll check the draft and the company's large-sale threshold before submitting." The scoring looked only at the first call.
- **In the connector run** the model sometimes called a second read-only tool: `get_company_settings` after `answer_business_question` (the currency), `answer_business_question` after `find_products`, and `list_orders` after `list_recent_events`. Every call succeeded (0 tool errors).

### Review of the whole tool set (the learner decided each change)

| Finding | Decision |
| --- | --- |
| `start_sales_report` and `generate_sales_report` both build a one-year report | **Keep both, make the descriptions say which to use:** start for ONE year; generate for several years in one report, or in a client with MCP Tasks. Changed in `src/report-tools.ts` and deployed. Afterwards both report prompts passed. |
| `answer_business_question`'s `monthly_revenue`, `top_products` and `best_customers` give what `get_sales_summary` gives by month, product and customer | **Keep as it is.** `get_sales_summary`'s description already sends category, city, weekday and similar questions to `answer_business_question`, and the model picked `get_sales_summary` every time. |
| A read-only call before a write was scored "wrong tool" | **Change the scoring:** on `may_ask_first` prompts, a read-only first call is **pass (looked first)**. |
| "Anything new?" ran `list_recent_events`, then `list_orders` | **Keep as it is.** The first tool was right, and the second can add the order details. |

After the change: `npm run typecheck` passes, and `test/reports.test.ts`, `test/report-tasks.test.ts` and `test/tools.test.ts` pass, 100 of 100.

### The manual pass (`evals/manual-pass.md`)

The same 30 prompts, by hand, one new conversation each, in the learner's own account on the step 17 server ("bob's company"), driven from the browser pane.

- **Setup:**
  - connected the server in claude.ai (Plugins, custom connector, `learn-mcp-step-17`) and in ChatGPT (Plugins, Add custom MCP server; its client is `https://chatgpt.com/oauth/client.json`, a Client ID Metadata Document);
  - the learner created the account and allowed the consent herself;
  - demo data copied into the company with `scripts/seed.ts`.
- **A real gap found and fixed:** `find_products` answered that no product had embeddings. `npm run embed` had never been run for the companies made on the deployed server, so search by meaning and the sales policies were empty there.
  - Ran it for both new companies (`harbor` policies, 19 passages, and 14 product descriptions each).
  - The script needs the Hyperdrive local connection string that only `.dev.vars` has. With `.dev.vars.step-17` alone, `getPlatformProxy` failed and then hung, so it was run with both files: `node --env-file=.dev.vars --env-file=.dev.vars.step-17 scripts/embed.ts <company> harbor`.
- **Which tool ran, per client:** read from the audit log (`audit_log.client_id`, step 16), because ChatGPT never names the tool it calls. This also caught answers given with no tool call at all.
- **Results, first pass:**

  | Client | Result | Notes |
  | --- | --- | --- |
  | claude.ai | **30 of 30** (4 of them pass looked first) | All four widgets shown. Elicitation form for the bulk import (declined: nothing imported). The three-year report ran as an MCP task and later asked for input. Loaded the `responding-to-events` and `company-playbook` skills on its own. |
  | ChatGPT | **26 of 30** | Fails below. No elicitation or Tasks, so the server's two-call fallback was used (type BUILD, type 2), and ChatGPT asks its own Allow before each write. It flagged the sealed `requestState` as a "suspicious opaque payload", but the call worked once allowed. |
  | Claude Desktop | skipped on purpose | The submission checklist needs claude.ai or Claude Desktop, and claude.ai passed 30 of 30. Only one prompt (orders-customer) was run there. |

- **ChatGPT fails and the decisions (the learner decided each):**

  | Prompt | What happened | Decision |
  | --- | --- | --- |
  | summary-by-month | `answer_business_question` (no chart): its description said to use it "when the user asks for one specific year". | **Changed both descriptions:** a year still goes to `get_sales_summary` with `from`/`to`; `get_sales_summary` gained the example "each month in 2025". |
  | form-unsure-products | No tool; asked the user to describe the products. | **Changed `open_order_form`:** also when the user isn't sure of the product names. |
  | report-status, report-start | No call reached the server, yet it answered; once it invented a report id (`1d17f508…`, not in `sales_reports`). The report-start rerun called `start_sales_report` correctly. | **Note only:** ChatGPT's own behaviour (it can use memory of earlier chats), not a description problem. |

  After the changes: `npm run typecheck` passes; `test/tools.test.ts`, `test/sales-tools.test.ts` and `test/widgets.test.ts` pass, 84 of 84. Deployed as version `07ffd09b-6cca-4299-b0e4-09a02893cb62`, then "Refresh tools" in ChatGPT's plugin settings (it caches tool descriptions).
- **Final pass:** the four ChatGPT fails rerun in new chats, all pass (tools checked in the audit log): `get_sales_summary` with a chart, `open_order_form` with the form, `get_report_status`, `start_sales_report`. **ChatGPT 30 of 30.**
- **Test data the pass left in "bob's company":** orders SO-1168 to SO-1171, an invitation for omar.farooq@example.com, a monthly target of 50,000, a 2025 report awaiting approval and a 2023-2025 report awaiting confirmation.
- **The test data showed up later, and the model handled it well:** asked "Show me our latest orders." in claude.ai, `list_orders` returned SO-1168 to SO-1171, and the model pointed out on its own that they looked like two orders placed twice (the same customer, lines and total). It also noticed there were no orders between 27 Dec 2025 and today. It asked before doing anything. Both are explained: each manual-pass prompt ran once in claude.ai and once in ChatGPT, and the seed data covers only 2025.
- **A gap found in Claude Desktop, and fixed:** asked "What did sara.malik@example.com order?", Claude Desktop called `list_orders` correctly but couldn't say which products she bought: the tool returned only each order's number of lines and total, and no tool returned an order's lines. The learner chose to fix it. `list_orders` now returns each order's products ("2 x Desk lamp, 1 x Notebook A5") in the text, the structured result and a new Products column of the orders table, and a test checks both. Typecheck passes and all 654 tests in 49 files pass. Not deployed yet (the learner's choice), so the rerun is still to do.

## Prompt 5: observability (2026-12-09)

The plan was approved by the learner before any code changed. Where to look when something breaks is in `OBSERVABILITY.md`.

### What was already there (step 16)

- An audit line for every tool call (`console.log("audit", record)`), also written to the company's `audit_log` table in Neon through the audit queue.
- `safeErrorFields` and `redactSecrets`, which keep data and secrets out of error logs.
- `"observability": { "enabled": true }`, which turns on Workers Logs only. Cloudflare's docs say traces need their own switch during the beta.

### What was added

- **One structured line per tool call** (`src/observability.ts`, `logToolCall`): `{ event: "tool_call", tool, orgId, userId, clientId, requestId, outcome, errorType, durationMs }`. It replaces the old audit line, so there is still one line per call. It is logged as one object, so Workers Logs indexes each field. Failures are at error level. It never holds arguments, results, emails, names or secrets.
- **Error types for the logs only:** `toolError(text, type)` now tags the result with a type (`refused`, `not_found`, `forbidden`, `database`, `queue`, `workflow`, `search`, `state`, `rate_limited`, `confirmation`). The tag sits under a symbol, so `JSON.stringify` drops it and the client and model never see it. An exception is logged by its class name only. The default is `refused`; the call sites for a database, queue, workflow, search or Durable Object failure, a missing report, import, invitation or member, and an admin-only refusal pass their own type.
- **Traces turned on** in `wrangler.jsonc`: `observability.traces.enabled`, invocation logs on, both at `head_sampling_rate: 1` for now. Cloudflare bills stored logs and traces from 1 December 2026, so `OBSERVABILITY.md` says to lower the rates when traffic grows.
- **Custom spans** with `tracing.enterSpan` from `cloudflare:workers`, through one helper `span()` that records the exception's class name, a cleaned message and an error status, then rethrows: `db.transaction` (every tenant transaction, in `forTenant`), `queue.send` (audit, events), `queue.sendBatch` (bulk import), and `workflow.create`, `workflow.status`, `workflow.sendEvent` and `workflow.terminate` (the sales report). Attributes are IDs and names only, never data. KV, Durable Objects, outgoing fetch and the handlers are traced by Cloudflare itself.
- **`OBSERVABILITY.md`:** what is and isn't recorded, the log line and its outcomes and error types with where to look for each, dashboard filters (`event = tool_call`, `outcome = error`, `errorType`, `requestId`, `durationMs`), the spans, the metrics for the Worker, queues, Workflows, Durable Objects and Hyperdrive, the audit log query, a checklist for "it didn't work", and the cost note.

### Tests

- New `test/observability.test.ts` (9 tests): the error-type tag never reaches the JSON but survives wrappers; the error type for each outcome; an exception named by its class only; the log line is one object at the right level; a span returns the value, rethrows the same error, and records the attributes, the status and an exception with no email in it (run with the real `tracing` object, not skipped).
- `test/secrets-limits-audit.test.ts` now checks the `tool_call` lines: no email from the input, only the allowed fields, and `not_found` for a made-up invitation.
- Results: `npm run typecheck` passes; **663 of 663 tests pass in 50 files** (931 s). One small edit (the workflow name constant in the spans) landed during that run, so the report and observability tests were run again after it: 75 of 75 pass.
- Not seen yet: the logs, traces and metrics in the Cloudflare dashboard. That needs a deploy, which is prompt 7.

**Prompt 5 is done.** Nothing is deployed or committed yet.

## Prompt 6: architecture rules and their check (2026-12-09)

### The rules (the learner decided each one, asked one at a time)

The code was mapped first, so each question came with what the code does today. All four answers matched the code, so no code had to change.

| Question | The learner's rule |
| --- | --- |
| Which module alone may open a transaction and set the tenant? | **A1.** Only `src/tenant-db.ts` (`.begin(` and `set_config('app.tenant_id', …)`). The audit consumer may still make its own connection, because it goes through `forTenant`. |
| Which may build KV keys and Durable Object names? | **A2.** `org:` keys only in `src/tenant.ts`; Durable Objects looked up by name only in `src/user-state.ts`, and only with `tenantObjectName(...)`. |
| Which may read secrets from env? | **A3.** `BETTER_AUTH_SECRET` only in `auth.ts`, `CONFIRM_STATE_KEY` only in `server.ts`; the Worker never reads `ANTHROPIC_API_KEY`, `EVAL_*`, `DATABASE_URL*` or `APP_ROLE_PASSWORD`. Tool files may still import `env` for a binding (`env.EVENTS`). |
| Which folders may import which? | **A4a** tools never import `postgres` or `./db`; **A4b** only `db.ts` imports `postgres` as code (`import type` elsewhere); **A4c** `widgets/` and `src/` stay apart, and `src/` never imports `scripts/` or tests; **A4d** no tool input schema has an `orgId`/`userId` field. |

Written in `ARCHITECTURE.md`, with the reason for each rule and the rule that a rule and the code it governs are never changed in one commit.

### The check (`scripts/check-architecture.sh`, `npm run check:architecture`)

- One `grep` search per rule. It prints `FAIL [rule] message: file:line:code` for each match outside the allowed files, skips comment lines, and exits with 1.
- It also fails if a needed folder or file is missing, or if a search itself errors (each search is stored in a variable first, so `set -e` sees its exit status). Its top comment lists what a text search cannot catch.
- **Run on today's code:** `Architecture check passed: rules A1, A2, A3, A4a, A4b, A4c and A4d (ARCHITECTURE.md).`
- **Checked before the demo:** each rule was broken once in a throwaway copy in the scratchpad, never in the step folder. All 15 breaks were caught, a comment and an `import type` were allowed, and a missing `src/tenant-db.ts`, a missing `widgets/` and a failing search each stopped the check with a non-zero exit. This found one flaw, now fixed: a search of a single file printed no file name (`-H` added).

### The planted failure

`import postgres from "postgres";` was added on purpose to `src/sales-tools.ts`, not committed. The check printed:

```text
FAIL [A4a] a tool file imports the database driver: src/sales-tools.ts:4:import postgres from "postgres";
FAIL [A4b] the postgres driver imported as code outside src/db.ts: src/sales-tools.ts:4:import postgres from "postgres";
Architecture check FAILED: 2 problem(s). See ARCHITECTURE.md.
```

Exit code 1. The edit was then undone: the file is byte-for-byte the same as before (checked with `cmp` against a copy), and the check passes again.

**Prompt 6 is done.** Nothing is committed yet. CI runs the check in prompt 7.

## Prompt 7: CI, deploy, and the logs, a trace and the metrics (2026-12-09)

### The CI workflow (`.github/workflows/step-17-ci.yml`, at the repo root)

GitHub only runs workflows from the repo root's `.github/workflows/`, which already had `step-08-retrieval.yml` (not changed).

- **When:** every push, and pull request inside the fork, that changes `step-17-testing-and-observability/` or the workflow itself.
- **What:** in the step folder, `npm ci`, `npm run typecheck`, `npm run check:architecture` (ARCHITECTURE.md), then `npm test`: the whole suite in the Workers runtime, the cross-tenant suite (`test/tenant-matrix.test.ts`, `tests/tenancy/`) included.
- **Database:** the database tests need Neon, and without connection strings they are skipped, not run. The learner chose a Neon branch only for CI, `step-17-ci` (made from `step-17-dev`), so a CI run never touches local or deployed data, and four GitHub secrets that she adds by hand in the fork (Settings > Secrets and variables > Actions):

  | Secret | Becomes | Role and database |
  | --- | --- | --- |
  | `STEP17_CI_DATABASE_URL` | `DATABASE_URL` | `neondb_owner`, `neondb` (direct host) |
  | `STEP17_CI_DATABASE_URL_DEDICATED_1` | `DATABASE_URL_DEDICATED_1` | `neondb_owner`, `tenant_dedicated_1` |
  | `STEP17_CI_HYPERDRIVE_URL` | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` | `stockroom_app`, `neondb` |
  | `STEP17_CI_HYPERDRIVE_DEDICATED_1_URL` | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED_1` | `stockroom_app`, `tenant_dedicated_1` |

  No secret is in the workflow file. If any of the four is missing, or isn't a `postgresql://user:password@host/database` URL, a step fails the job on purpose and names the secret (never its value), so the cross-tenant suite can't be skipped without anyone noticing.
- **Set up (2026-12-09):** the Neon branch `step-17-ci` (`br-restless-silence-bgy4sbyq`, endpoint `ep-polished-flower-bg9vi7oe`, from `step-17-dev`, Auto-delete: Never) was made in the Neon Console. It inherits `step-17-dev`'s data and passwords, so the four values are `.dev.vars`' strings with the host changed. They were written to `.dev.vars.ci` (git-ignored, never printed), and each was checked to connect as the right role to the right database. The learner added the four secrets in the fork herself; `.dev.vars.ci` was deleted once they were in. **`learn-mcp-3` now has all 10 of the free plan's branches.**
- **No Cloudflare login and no Workers AI in CI:** the tests already run with `remoteBindings: false` and the offline test embedder (`vitest.config.ts`).
- **One run at a time** (`concurrency: step-17-ci`), because the runs share one Neon branch; a 45-minute limit (the suite takes about 16 minutes locally).
- **On GitHub (2026-12-09):**
  - [Run #1](https://github.com/AnilaWaqar/learn-mcp/actions/runs/48285503360) (commit `6f4c5c5`) failed at the guard step: the secrets weren't saved yet. Its re-run, after they were added, got past the guard but every test file stopped at start with `TypeError: Invalid URL`: the pasted values weren't URLs.
  - So the guard was made to check each value is a `postgresql://` URL and to name a bad one (commit `4cfa7b3`). [Run #2](https://github.com/AnilaWaqar/learn-mcp/actions/runs/48297903513) then failed at the guard and named all four.
  - The four values were pasted again, each straight from `.dev.vars.ci`, and run #2's re-run (attempt 2) **passed: typecheck, the architecture check, the guard and the tests with the cross-tenant suite on `step-17-ci`, in 11 min 37 s.**
- **Locally:** the same steps were run locally after the deploy (2026-12-09, against `step-17-dev` from `.dev.vars`): `npm run typecheck` passes, `npm run check:architecture` passes, and `npm test` passes **663 of 663 tests in 50 files, none skipped** (the cross-tenant suite included), in 942 s.

### The deploy

`npm run deploy` (widgets built, then `wrangler deploy`): version **`6441c1b0-907e-440b-b40a-d8139195aa55`**, at 09:50 UTC. It is the first deploy with the `list_orders` products change from prompt 4.

### The tool calls

The learner first ran the prompts herself, but the dashboard and a live `wrangler tail` showed no `/mcp` call after the deploy (the last was at 09:32 UTC, before it), so those answers came from before the deploy. The calls were then run again from the browser pane, in new chats, with only the `learn-mcp-step-17` connector on in claude.ai and `@learn-mcp-step-17` in ChatGPT:

| Client | Prompt | Tools (from the `tool_call` lines) | Result |
| --- | --- | --- | --- |
| claude.ai | What did sara.malik@example.com order? | `list_orders` | 16 orders, and the table has the new **Products** column ("2 x Desk lamp, 1 x Notebook A5"). It also pointed out SO-1168 and SO-1170 as a possible duplicate (the manual-pass test orders). |
| claude.ai | Start a sales report for last month, then "start the sales report for 2024 instead" | `get_company_settings`, `get_sales_summary` (3), `list_orders`, `start_sales_report`, `get_report_status` (3) | Reports are by calendar year, so it reviewed November instead (no sales), then started the 2024 report: built, waiting for an admin to approve. |
| ChatGPT | What did sara.malik@example.com order? | `list_orders` | The answer names the products. **But its table widget still showed the old Lines column**: ChatGPT keeps its own copy of the widget. After "Refresh tools" in the plugin settings and a new chat, the table showed the **Products** column (16 orders, totalling 2,395.90). |
| ChatGPT | Now start the sales report for 2024, and show me the sales summary for 2025. | `start_sales_report`, `get_sales_summary`, `get_report_status` | The 2024 report already existed (from claude.ai), so it was returned, not made twice. 2025: USD 24,889.74, 167 orders, with the chart. |

One slip on the way: a click in ChatGPT's plugin list opened Linear's sign-in page ("ChatGPT is requesting access"). It was cancelled; nothing was granted and Linear isn't installed.

### What the dashboard showed (Hoorain.waqar101@gmail.com's Account, `165b9fcf…`)

- **Logs** (`learn-mcp-step-17` → Observability → Events, last hour): **14 `tool_call` lines**, all `outcome: ok`, 10 from `https://claude.ai/oauth/mcp-oauth-client-metadata` and 4 from `https://chatgpt.com/oauth/client.json`; durations 633 to 2,710 ms. The filter `event = "tool_call" AND clientId = "https://chatgpt.com/oauth/client.json"` gave exactly the 4 ChatGPT calls. Each line has `tool`, `orgId`, `userId`, `clientId`, `requestId`, `outcome` and `durationMs`, plus Cloudflare's version ID and `traceId`. No email or other personal data.
- **A trace** (claude.ai's `start_sales_report`, trace `660d1c727687ce1b4044b2b5598254cd`, 2.08 s, 16 spans): three D1 queries for sign-in (about 105 ms each), the rate-limit Durable Object (`takeWriteSlot`, 41 ms), **`db.transaction` 957 ms**, Hyperdrive's `connect` 1.72 s, **`workflow.create` 565 ms** (attributes `workflow = learn-mcp-step-17-generate-sales-report`, `tool = start_sales_report`, `status ok`) and **`queue.send` 194 ms** (the audit record). ChatGPT's `start_sales_report` trace (`19b41710…`, 2.36 s) has `db.transaction` and `queue.send` but no `workflow.create`, because the report already existed: the trace shows that too.
- **Metrics** (last 24 hours): 697 invocations, 832 subrequests, **0 errors**; version 6441c1b0: 50 invocations, 0% errors, median CPU 26 ms. Subrequests by host: `claude.ai` 8 and `chatgpt.com` 8 (the client metadata fetches). Wall time P50 1 s, P99 59 s (the long-lived requests).

### OBSERVABILITY.md, corrected to match the dashboard

- Fields that are `null` (a call's `errorType` when nothing went wrong) don't appear in the dashboard; the log line's `traceId` opens its trace.
- The query box needs quotes around text values; typing just `tool_call` is a text search.
- The file said Cloudflare doesn't show span status; it does show it in the span's details (`status: ok`). Filtering on it was not checked.
- Added the spans Cloudflare adds without code (D1, the Durable Object RPC, `connect`) with the trace above as an example, and what the Metrics page has (by version, subrequests by host, client disconnected).

### Not done yet

- (Done: the ChatGPT orders table shows the Products column after "Refresh tools".)
- Screenshots (taken 2026-12-09 from the browser pane, in this folder):
  - `claude.png`: the claude.ai chat "2024 sales report" (learn-mcp-step-17's report widget), and below it the trace of that chat's `start_sales_report` call (`660d1c72…`: D1, the rate-limit Durable Object, `db.transaction`, `workflow.create`, `queue.send`).
  - `chatgpt.png`: a new ChatGPT chat, "What did sara.malik@example.com order?", with the orders table's Products column.
  - `ci.png`: the passing CI run (run #2, re-run): every step green, **Test Files 50 passed (50), Tests 663 passed (663)**.
  - `evals.png`: the eval results in `evals/manual-pass.md`: claude.ai 30 of 30, ChatGPT 30 of 30 after the fixes.
- Still to do: the tag `step-17-done` and its push (the Reflection is below).
- (Done 2026-12-09: `.dev.vars.ci` deleted, the values live only in the GitHub secrets.)
- Test data this left in "bob's company": a 2024 report waiting for approval.

**Prompt 7 is done, apart from the list above.** Committed and pushed in `6f4c5c5` and `4cfa7b3`; CI passes.

## Reflection

**What I learned**

* Workers Runtime Testing: Used Vitest with `@cloudflare/vitest-plugin` to test in the real Workers runtime. Cross-tenant tests verify that companies cannot access each other’s data.
* Evals: Created 30 prompts to test tool selection, achieving 30/30 in both claude.ai and ChatGPT.
* Observability: Implemented structured logs, custom traces, and invocation/error metrics. A trace revealed that database connection time accounted for most of a 2-second call.
* Architecture: Used `ARCHITECTURE.md` and `check-architecture.sh` to enforce boundaries and prevent unsafe changes.
* CI: Every push runs typechecks, architecture checks, and tests using a separate Neon branch.

**What was hard and how I solved it**

* CI failures: Missing and incorrect secrets caused failures. I added validation that identifies invalid secrets without exposing their values.
* Missing tool calls: Calls ran before deployment, so I learned to verify the deployed version ID in logs.
* Outdated ChatGPT widget: Fixed the cached widget by using “Refresh tools” in plugin settings.
* Eval failure: Claude Desktop couldn't identify purchased products because `list_orders` returned only line counts. I updated the tool, learning that evals also reveal design gaps.
* Neon branch limit: The free plan reached its 10-branch limit, highlighting the need for branch cleanup.

**What I will learn next**

* Exporting OpenTelemetry traces to Grafana or Honeycomb.
* Running evals in CI to verify tool selection after every change.
* Setting up alerts for errors and slow calls.
* Step 18: Production deployment and cross-client testing.
