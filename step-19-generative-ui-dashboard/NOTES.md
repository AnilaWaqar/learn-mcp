# Step 19 notes: Generative UI, an intent-driven sales dashboard

**Live server:** https://learn-mcp-step-19.stockroom-fde.workers.dev/mcp

This is the step 18 server (32 tools, 4 widgets), copied to become step 19's intent-driven dashboard.

## Prompt 1: the copy and the resources (2026-12-10 and 2026-12-11)

### The copy

- **Copied** step 18's source and config: `src/`, `widgets/`, `scripts/`, `test/`, `tests/`, `db/`, `policies/`, `auth-migrations/`, `evals/`, `ARCHITECTURE.md`, `OBSERVABILITY.md`, `SECURITY.md`, `TENANCY.md`, `CHANGELOG.md`, `sample-import.csv`, `.dev.vars.example`, and the package, TypeScript, Vitest and Wrangler config. Only files git tracks were copied, so no `.dev.vars` file came along.
- **Not copied:** the bootcamp's `README.md`, `NOTES.md`, `TEST-PLAN.md`, `RELEASE.md` (both are step 18's records; `DEPLOYMENT.md` links to them), the screenshots, `evals/results.*`, `node_modules/`, `.wrangler/` and `dist/`.
- **Every `step-18` name became `step-19`:** the Worker, package and MCP server names, the skills' `server:` lines, the queues, the Workflow, the evals' default server, and the branch and env-file names. The migration files in `db/` were left as they are, because their checksums are recorded in each database. `test/entrypoints.test.ts` now checks that messages from step 18's queues are dropped.
- **`compatibility_date` is 2026-12-10,** the day the step was created (UTC). Wrangler 4.172.1 is still the newest release, so the pins are step 18's.

### No staging (the learner's decision)

Staging would need 2 more Hyperdrive configs, and the account had only 2 left. So `wrangler.jsonc` has dev (the top level, never deployed) and `env.production` only. `src/resource-names.ts`, `test/environments.test.ts` and the npm scripts were changed to match. `npm run deploy` now deploys production. `DEPLOYMENT.md` explains this and what has to happen before each deploy.

### CI

`.github/workflows/step-19-ci.yml` runs the typecheck, the architecture check and the tests that need no database. It uses no secrets and deploys nothing. **It skips most of the cross-tenant suite,** so the full `npm test` runs locally before every commit and deploy.

### Cloudflare resources

| Resource | Name | ID |
| --- | --- | --- |
| D1 (4 auth migrations applied) | `learn-mcp-step-19-auth` | `8413238e-d1ef-4008-a58a-ba30da152594` |
| KV | `learn-mcp-step-19-cache` | `f498f9f3888f4db98fcd7658c38a9ea0` |
| Hyperdrive, shared (`neondb`), caching off | `learn-mcp-step-19` | `d308f31268d24b89b25f1691771fc2d9` |
| Hyperdrive, dedicated (`tenant_dedicated_1`), caching off | `learn-mcp-step-19-dedicated-1` | `0463d52b03bd4cfdabfa1d67260cbb94` |
| Queues | `learn-mcp-step-19-order-imports`, `-events`, `-audit`, each with its `-dlq` | |

`npm run deploy:check` shows production bound only to these.

### Neon: two new branches in `learn-mcp-4`

| Branch | From | Endpoint | Used by |
| --- | --- | --- | --- |
| `step-19` | `step-18` | `ep-fragrant-king-bghng2go` | The deployed server, through Hyperdrive |
| `step-19-dev` | `step-18-dev` | `ep-icy-band-bgze75is` | Local work and the tests |

- Both have **Auto-delete: Never.** The project now has 7 of 10 branches.
- Each branch inherited its parent's data (the `step-19` branch holds 512 orders, `step-19-dev` holds 167) and its parent's `neondb_owner` password. With the learner's OK, only that password was taken from step 18's git-ignored files. `stockroom_app` got a new password on each branch, and `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` are new. They are only in the git-ignored `.dev.vars` (dev) and `.dev.vars.step-19` (production).
- `app-role.ts`: `stockroom_app` logs in on both branches. It isn't a superuser and doesn't bypass row-level security.
- `migrate.ts --all` on both branches: 0 applied, 17 already applied, in both databases.

### Free-plan limits now

| Limit | Used |
| --- | --- |
| Hyperdrive configs | **10 of 10.** Step 20 needs a decision first |
| D1 databases | 5 of 10 |
| Neon branches in `learn-mcp-4` | 7 of 10 |
| Cron triggers | 3 of 5 now, 4 after the first deploy |

### Checks

- `npm install`: 0 vulnerabilities. Typecheck and architecture check: pass.
- `npm run test:offline`: 414 passed, 268 skipped (they need the database), in 52 files.
- **`npm test` on `step-19-dev`: 682 of 682 passed, in 52 files, none skipped** (1,146 s), the cross-tenant suite included. That is step 18's 683, less one environment test that checked staging.

## Prompt 2: the dashboard design (2026-12-11)

Designed in plan mode and approved by the learner. The design is in [DASHBOARD.md](DASHBOARD.md). Nothing was built yet.

- **One new composed screen:** a `show_dashboard` tool where the model picks 1 to 4 panels from a fixed list (`kpis`, `trend`, `ranking`, `orders`, `forecast`, `draft`, `imports`, `reports`). The server fills each panel for the signed-in company only. An unknown panel is refused by the Zod schema, and the model never sends HTML.
- **The panels draw on every store the server has:** Neon for sales, the user's Durable Object for the draft order, the imports table the queue fills, and the report runs of the Workflow.
- **A new `get_sales_forecast` tool:** a simple trend, always labelled as an estimate.
- **A widget library of five parts:** KPI card, table, chart, form and report. The four existing screens will be rebuilt from it.
- **Ten example intents** are mapped to their tools, skills and screens. Two of them (the order form, and a policy question answered in text) deliberately keep a fixed screen or no screen.

## Prompt 3: the widget library (2026-12-11)

- **`widgets/_lib/`** holds the five parts. Every one takes the same `title` and `caption` props, uses the host's theme (`theme.css`) and one shared stylesheet (`lib.css`, every class starting with `w-`, so parts can share the dashboard's page):

  | Part | What it shows |
  | --- | --- |
  | `KpiCard`, `KpiRow` | A headline number and its change against the previous period, said in words as well as colour |
  | `DataTable` | Rows, sortable, with an optional footer such as "Load more" |
  | `BarChart` | Bars, the same numbers as a table, and estimate bars (pale, dashed, labelled "est.") for the forecast |
  | `Form`, `Field`, `PrimaryButton` | Labelled fields and one action, with a status line screen readers announce |
  | `ReportView` | A job's status badge, progress and stages, then its totals, a series and ranked lists |

- **The four screens are rebuilt from it:** orders table (`DataTable`), sales chart (`KpiRow` and `BarChart`), order form (`Form`), report progress (`ReportView`). Their tools, data and behaviour are the same as in step 18. Each screen's own CSS file is no longer used.
- **Descriptions for the model:** each screen in `src/widgets.ts` now names its part (TABLE, CHART, FORM, REPORT), says when to pick it and names the screen to pick instead.
- **New test, `test/widget-library.test.ts`:** no part puts tool text into the page as HTML, every part takes the shared props, every screen is built from the library, and every description says when to pick it and what not to use it for.
- **Checks:** typecheck and architecture check pass. The widget tests pass (110 of 110 in 3 files). All four screens were looked at in the preview host, one of them in dark mode. The full suite runs after prompt 4.

## Prompt 4: the dashboard tools (2026-12-11)

Built from the design in [DASHBOARD.md](DASHBOARD.md). The server is now version 1.1.0, with 34 tools and 5 widgets. Not deployed yet.

- **`show_dashboard`** (`src/dashboard.ts`, `src/dashboard-tools.ts`, `widgets/dashboard/`): the model picks a period and 1 to 4 panels from a fixed list: `kpis`, `trend`, `ranking`, `orders`, `forecast`, `draft`, `imports` and `reports`.
  - **Approved parts only:** an unknown panel kind is refused by the schema, and the error lists the allowed kinds. There are at most 10 rows a panel and no company or user in the input.
  - **One transaction:** every database panel is filled in one tenant transaction (row-level security). The draft comes from the caller's own Durable Object. Imports are the caller's own; reports are the company's.
  - **Periods:** calendar periods are counted from today. A custom range of whole months (for example one month for the monthly review) is compared with the months just before it. Any other range is compared with the same number of days before it.
  - **The screen:** each panel is drawn with a library part. Period buttons call `show_dashboard` again through the host, then tell the model the new period with `updateModelContext`. That step is best effort: a host without it still shows the new period.
  - **Text too:** the text answer carries every number, for clients without screens.
- **`get_sales_forecast`** (`src/forecast.ts`): a straight line through the last 12 complete months with sales, for 1 to 6 months ahead.
  - Every forecast month is `estimate: true` and says "ESTIMATE" in its text.
  - It refuses with fewer than 6 months of sales.
  - It is shown on the Sales chart, with pale "est." bars.
- **Skills:**
  - `monthly-sales-review` 1.3.0 now makes one `show_dashboard` call, and falls back to the old calls.
  - New shared skill `sales-dashboard`: the map from everyday questions to a tool and its panels.
- **Also updated:** scopes (both tools read only) and the untrusted-text marks, the routing prompts in `evals/widgets.json` (4 dashboard and 2 forecast prompts), the preview host (`?widget=dashboard`, `?widget=sales-chart&forecast=1`), `TENANCY.md` and `CHANGELOG.md`. `evals/tool-choice.json` is left for prompt 5.
- **New tests:**
  - `test/forecast.test.ts` and `test/dashboard.test.ts`: offline checks of the schema, periods, text and skills.
  - `tests/tenancy/dashboard.test.ts`: company sales for everyone in the company and no one outside it. The draft and the imports only for their owner, even inside one company. No company taken from the model.
  - Both cross-tenant suites (`tests/tenancy/data.test.ts`, `test/tenant-matrix.test.ts`) call every panel and the forecast across companies.
- **Checks:**
  - Typecheck and the architecture check pass.
  - **`npm test` on `step-19-dev`: 760 tests in 56 files.** In the full run, 752 passed and 8 failed, all in the new tests. Three things were wrong:
    - the forecast's "no sales" message didn't say how many months it needs;
    - a routing test didn't know the new result shapes;
    - the cross-tenant matrix needed more than 180 s for its extra calls (now 300 s).
  - After the fixes, the four files with those tests pass (111 tests). The full suite wasn't run again as one run.
  - An earlier full run failed before any test ran, because the widgets were rebuilt while it was starting. That wasn't a code fault.
  - I looked at the dashboard (light and dark, switching the period) and the forecast in the preview host.

## Prompt 5: the evaluation and the deploy (2026-12-11)

- **The evaluation:** 20 realistic prompts in `evals/dashboard.json`. Each has the expected tool, its screen and, for `show_dashboard`, the panel kinds it must include.
  - The mix: 8 dashboards, 5 charts (2 of them forecasts), 2 orders tables and 1 form. 4 prompts should show no screen (a policy question, a category question, the draft alone, settings).
  - None changes data.
- **Recording and scoring:** what was seen in each client goes in `evals/dashboard-results.json`. `npm run evals:dashboard` scores it with one rule (`scripts/dashboard-score.ts`) and writes `evals/dashboard-results.md`. `evals/manual-pass.md` says how to run it.
- **Test, `test/dashboard-evals.test.ts`:** every prompt is a real read-only tool with the expected screen, and answers its arguments without an error. It also checks the scoring rule. 35 of 35 pass.
- **Before the deploy:** typecheck and the architecture check passed. **`npm test` on `step-19-dev`: 795 of 795 passed, in 57 files, in one run** (1,097 s).
- **Deployed** with `npm run deploy` (production only): version `cee8ec59-6a70-47ff-be42-c18e0332c770`.
  - `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` were set from the git-ignored `.dev.vars.step-19`, without printing them.
  - The hourly cron is on, so the account has 4 of 5 cron triggers.
- **Eval user:** made on production with `npm run evals:setup`, with the demo data copied into its company: 167 orders, 12 customers and 14 products.
- **Smoke test** (`npm run smoke`): a request without a token is refused (401), OAuth sign-in works, the server lists 34 tools, and `list_orders` reads orders from the database. The cross-company spot check was skipped: no second smoke user is set. The cross-tenant suite covers it.
- **Claude run (claude.ai web, Sonnet 5.5 medium, 2026-12-11): 19 of 20 passed the first time, 20 of 20 after one fix.** The connector `learn-mcp-step-19` was added with a new account, and its company got the demo data. Each prompt ran in a new chat; the tool, the request and the screen were read from the chat. The full table is in `evals/dashboard-results.md`.
  - The eight dashboard prompts chose `show_dashboard` with sensible panels. Claude often loaded the `sales-dashboard` skill first, and the monthly review followed the skill's single dashboard call.
  - **The first failure, dash-draft-import** ("What's in my draft, and did my import finish?"): Claude called `view_draft` (text), then searched past chats for an import id and used the **step 18** connector's `get_import_status`. The step 18 connector is also on in this account, which a real Stockroom user wouldn't have. The two-store question still doesn't make Claude prefer one dashboard over two single tools.
  - Two passes also called a step 18 tool: `get_report_status` after the reports panel, and `view_draft`. Same cause.
  - Single views went to their fixed screens: forecasts to the chart, rankings and the monthly trend to `get_sales_summary`, orders to the table, and a new order to the form. Policy, category, draft and settings questions got text only. The policy question abstained, because this company has no policy documents.
  - `scripts/record-eval.ts` records one observation and rebuilds the table.
- **The fix (version `c3c4e32d-32be-4766-acba-c880c6a58221`).** Only tool descriptions changed:
  - `view_draft`: when the same question also asks about imports, reports or sales, call `show_dashboard` with a draft panel plus those.
  - `get_import_status`: it needs the import_id from this conversation; without one, use `show_dashboard`'s imports panel and don't look for an id elsewhere.
  - `show_dashboard`: names the draft-and-import case and says it is the way to check imports or reports without an id.
  - Checks: typecheck, the architecture check and the five tool, dashboard, eval and widget test files (206 of 206) passed. The full suite wasn't rerun, because only description text changed. The smoke test passed on the new version.
  - **Rerun with step 18 still on:** the same failure, because Claude chose step 18's `get_import_status`, whose description this step doesn't change.
  - **Rerun with only the step 19 connector on** (step 18 switched off in claude.ai for this one prompt, then on again): `show_dashboard` with `draft` and `imports`, one screen. Recorded as a pass, with this history in the result's note.
  - **Lesson:** a model chooses among every connected server's tools. Two servers with the same tool names compete, and past chats can feed it ids from the other one, so evaluate with only the server under test connected.
 two intents in one chat, two different screens. "How did we do in Q3 2025?" gave the dashboard (KPI cards and charts); "Now show me sara.malik@example.com's orders." gave the orders table.
- **ChatGPT run (chatgpt.com web, free plan, 2026-12-11, version `c3c4e32d`): 18 of 20 passed the first time, 20 of 20 after a second fix.** The server was added as a custom MCP server, `learn-mcp-step-19`, signed in as the same account, and picked in each new chat with `@learn-mcp-step-19`. Step 18 isn't connected in this ChatGPT account.
  - **How it was read:** ChatGPT doesn't show a tool's arguments. The tool name came from the chat ("Opened Show a sales dashboard") and from the server's own log lines (`wrangler tail`, which records the tool name and never the arguments). The panels came from the dashboard's sections on screen and in the answer.
  - **dash-morning failed (wrong panels):** the morning overview used `kpis`, `orders`, `imports` and `reports`. ChatGPT left out the `draft` panel and picked the latest orders.
  - **dash-heading failed (wrong panels):** "2025's numbers and where we're heading next" gave a dashboard of `kpis`, `trend` and `ranking`, then a separate `get_sales_forecast` call: two screens, where one with a `forecast` panel was expected.
  - Everything else matched Claude: `draft` plus `imports` in one dashboard (the fixed descriptions held here), forecasts on the chart, rankings and the trend through `get_sales_summary`, orders in the table, the form, and text only for policy, category, draft and settings. Tool names for the four text prompts come from the server log.
  - **Two things to watch:**
    - ChatGPT said the forecast covers January to March 2026, the months after the last month with sales, not the next calendar quarter. The tool does this on purpose, and the answer said so.
    - In one answer ChatGPT's own text gave Sara Malik's total as 2,259.90, while the tool and the table said 2,258.90. Numbers in the model's prose can drift, so the screen and the text summary are the record.
- **The second fix (version `0292e29d-2a4e-4a7d-9e30-ff511d497d1c`).** Only tool descriptions changed:
  - `show_dashboard`: a morning overview or "what needs my attention?" is `kpis`, `draft`, `imports` and `reports`. A question that also asks about the future puts a `forecast` panel in the same dashboard, instead of calling `get_sales_forecast` as well.
  - `get_sales_forecast`: when the question also wants past numbers, use `show_dashboard` with a forecast panel.
  - Checks: typecheck, the architecture check and the same five test files (206 of 206) passed. The smoke test passed on the new version.
  - ChatGPT keeps the tool descriptions it loaded, so **Refresh tools** was pressed in the plugin's settings before the rerun.
  - **Rerun of the two failures:** the morning overview had `kpis`, `draft`, `imports` and `reports`. "2025's numbers and where we're heading next" gave one dashboard with `kpis`, `trend`, `ranking` and `forecast`. Both pass, and the first runs are kept in each result's note.
  - The other 18 ChatGPT prompts and the Claude prompts were not rerun on this version. Only these two descriptions' wording changed.
 the same two intents in one ChatGPT chat. "How did we do in Q3 2025?" gave the dashboard; "Now show me sara.malik@example.com's orders." gave the orders table.

## Prompt 6: where generative UI worked, and where a fixed UI was better (2026-12-11)

The evidence is the evaluation above: 20 prompts in each client, the two rounds of fixes, and the screens in `claude.png` and `chatgpt.png`.

### Where generative UI worked well

- **Overview questions that cross several stores.**
  - "Give me my morning overview" put this month's sales (Neon), the user's own draft (Durable Object), their imports (Queue) and the company's reports (Workflow) on one screen.
  - No fixed screen showed those together. Before this step, the user would have needed four tool calls and four screens.
- **The same question, sized to what was asked.**
  - "How did we do in Q3 2025?" gave KPIs, the monthly trend and top products.
  - "2025 at a glance: totals, top customers and the latest orders" gave KPIs, a customer ranking and an orders table.
  - The model chose the panels; the server only filled approved kinds for the signed-in company.
- **Past and future in one place.** After the second fix, "2025's numbers and where we're heading next" put a forecast panel, labelled as an estimate, beside the actual numbers.
- **Following up without asking again.** The period buttons call `show_dashboard` again through the host and update the model's context, so the user can switch from this quarter to last quarter without typing.
- **Both clients, one server.** The same tool, panels and widget worked in Claude and ChatGPT. Every number is also in the text answer, so a client without screens still gets the answer.

### Where a fixed UI was better

- **Entering an order.** "I want to put in a new order" should always open the same form, with the same fields and checks. A form the model designs each time could miss a field or change the order of steps. Both clients opened `open_order_form` every time.
- **Single, repeated views.**
  - A ranking ("top 5 customers"), a monthly trend or one customer's orders is one chart or one table. The fixed `get_sales_summary` and `list_orders` screens were simpler and gave the same layout every time.
  - Wrapping them in a one-panel dashboard would add nothing.
- **Answers that are words, not screens.** Policy questions (with citations, or abstaining when there is no policy), the category question, the draft alone and the company settings were better as plain text. Both clients showed no screen for these, as intended.
- **Anything that changes data.** Confirmations, approvals and payments stay on fixed tools with elicitation (step 16). The dashboard is read-only on purpose.

### What the evaluation taught about steering the model

- **The model's choice depends on descriptions, and on every tool it can see.**
  - In Claude, a draft-and-import question first went to `view_draft`, and then to the step 18 connector's `get_import_status`, found through a past chat.
  - Better descriptions alone didn't fix it while step 18 was on. With only the step 19 connector on, it chose one dashboard.
  - Evaluate with only the server under test connected.
- **Panel choice needs examples in the description.** ChatGPT dropped the draft from a morning overview and split an outlook into a second screen. Naming those two cases in `show_dashboard`'s description fixed both. ChatGPT needed **Refresh tools** to load the new wording.
- **Approved parts keep it safe.** The model never sends HTML or SQL. It picks from 8 panel kinds, and Zod refuses anything else with a list of the allowed kinds. Every panel runs inside the caller's tenant transaction, and the draft panel reads only the caller's own Durable Object. A model that chooses the layout still can't choose whose data fills it.

### Polish done in this step

- Fixed screens rebuilt from one widget library (`widgets/_lib/`), so the dashboard and the fixed screens look the same in light and dark.
- Each widget's description says when to pick it and when not to.
- Two rounds of description fixes, each deployed only after the user's yes, with the first runs kept in the results.

## Reflection

- **What I learned:** In Generative UI, the model selects a screen from approved options, while the server controls which company's data is displayed. Dashboards work best for overviews, while fixed screens are better for forms and individual tables.
- **What was hard, and how I got past it:** The model did not always select the dashboard correctly. Claude Step 18 caused confusion, and ChatGPT sometimes skipped panels. I improved this by adding clear examples to descriptions, refreshing the tools, and testing with only one server.
- **What I will learn next on my own:** Automate the 20-question evaluation using the Claude API so that every description change is tested before deployment.
