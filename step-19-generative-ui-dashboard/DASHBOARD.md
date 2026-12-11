# The dashboard design (step 19, prompt 2)

Approved by the learner on 2026-12-11. Prompts 3 and 4 build it; anything that changes while building is noted here.

## Context

Step 19's ask: a manager asks in plain words ("how did we do last quarter?") and gets the right screen, in Claude and ChatGPT. Today the server (copied from step 18) has 32 tools and 4 fixed widgets, one per tool (`src/widgets.ts`: ordersTable, salesChart, orderForm, taskStatus). The model can pick a widget only by picking its tool, so it can't combine views, and nothing shows a KPI summary, the draft order (Durable Object), import status (Queue) or recent report runs (Workflow) on screen. Book lesson 20.10's "approved parts" model is the target: the model chooses and combines; the server allows only known panel types and fills them for the signed-in company.

## Design

### 1. Widget library (prompt 3)

`widgets/_lib/` with five React components, consistent props (`title`, `caption`, plus data) and the existing `theme.css` host theming:

| Component | Shows | Used by |
| --- | --- | --- |
| `KpiCard` (and `KpiRow`) | A number, its change against the previous period, a label | dashboard `kpis` panel |
| `DataTable` | Rows, sortable, optional "load more" | orders-table, dashboard `orders`, `draft`, `imports`, `reports` |
| `BarChart` | Bars plus the same numbers as a table; optional "estimate" bars | sales-chart, dashboard `trend`, `ranking`, `forecast` |
| `Form` | Fields and a submit that calls a tool | order-form |
| `ReportView` | Status, progress and the finished report | task-status, dashboard `reports` |

The four existing widgets are rebuilt from these, with the same tools and output, so nothing breaks. Each `WIDGETS` description in `src/widgets.ts` is rewritten to say when to pick it and when not to.

### 2. New tool: `show_dashboard` (read-only, widget `dashboard`)

Input (Zod, strict): `title` (short), `period` (`this_month`, `last_month`, `this_quarter`, `last_quarter`, `this_year`, `last_year`, or `from`/`to`), and `panels`: 1 to 4 items, a discriminated union on `kind`:

| `kind` | Data source (existing helper) | Component |
| --- | --- | --- |
| `kpis` | `salesTotals` for the period and the previous one (`src/sales.ts`) | KpiRow: revenue, orders, average order, change % |
| `trend` | `salesSummary` group `month` | BarChart |
| `ranking` (`by`: product or customer, `limit` ≤ 10) | `salesSummary` | BarChart |
| `orders` (`limit` ≤ 10) | `listOrders` | DataTable |
| `forecast` | the new forecast function | BarChart with estimate bars |
| `draft` | `userStateFor(...)` view of the caller's draft (`src/user-state.ts`) | DataTable |
| `imports` | a new `recentImports` query on `public.imports` | DataTable |
| `reports` | a new `recentReports` query on `public.sales_reports` | ReportView list |

- **Tenant isolation:** no company or user in the input; every panel runs through the existing tenant transaction (`src/tenant-db.ts`) and `userStateFor` from the verified token. Read scope only.
- **Approved parts only:** an unknown `kind` fails Zod, and the error lists the allowed kinds, so the model can retry or answer in text. No HTML ever comes from the model.
- **Small results:** totals and at most 10 rows per panel. The text summary carries every number, so a client without widgets still gets the answer.
- **Model context:** the dashboard's period buttons call `show_dashboard` again through the host (`callServerTool`) and then `app.updateModelContext(...)` with the new period, so a follow-up question uses it (practice question 15).
- Untrusted names are rendered as React text, never as HTML (lesson 20.7).

### 3. New tool: `get_sales_forecast` (read-only, widget `salesChart`)

The next 1 to 6 months from the last 12 complete months, by a simple linear trend, returned with the actual months and labelled `estimate: true` in data and text. It refuses with a clear message when there are fewer than 6 months of data. The same function feeds the `forecast` panel.

### 4. Skills (prompt 4)

- `monthly-sales-review` (1.2.0 → 1.3.0): step 3 becomes one `show_dashboard` call (kpis, trend, ranking by product, orders), plus `get_company_settings`. The narrative rules stay.
- New shared skill `sales-dashboard`: the intent map below, so "how did we do…" questions reliably get the same panels (practice question 12). Served like the other shared skills (`src/skills.ts`).

## Ten example intents

| # | User says | Tool(s), skill | Screen |
| --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_dashboard` (kpis, trend, ranking product), skill `sales-dashboard` | KPI row + 2 charts |
| 2 | "Show me next quarter's sales forecast." | `get_sales_forecast` (months 3) | Chart with estimate bars |
| 3 | "Give me the monthly sales review for November." | skill `monthly-sales-review` → `get_company_settings`, `show_dashboard` (kpis, trend, ranking product, orders) | KPI row, 2 charts, table + written review |
| 4 | "Who were our top 5 customers this year?" | `get_sales_summary` (group customer, limit 5) | Chart |
| 5 | "Show me sara.malik@example.com's orders." | `list_orders` (customer_email) | Orders table |
| 6 | "Morning overview: what needs my attention?" | `show_dashboard` (kpis this_month, draft, imports, reports) | KPI row + 3 tables |
| 7 | "What's in my draft, and did my import finish?" | `show_dashboard` (draft, imports) | 2 tables |
| 8 | "I want to put in a new order." | `open_order_form` | Form |
| 9 | "How far along is the 2025 report?" | `get_report_status` (or the `reports` panel when no ID is given) | Report |
| 10 | "Can I give a new client 15% off?" | `search_sales_policy`, skill `sales-policy-answers` | None: text with citations |

Fixed screens stay where the task is repeated and known (8, the order form) or where the answer is text (10). These cases go into `NOTES.md` for prompt 6.

## Files

- New: `src/dashboard.ts` (panel schema, `buildDashboard`), `src/dashboard-tools.ts` (registers both tools), `src/forecast.ts`, `widgets/_lib/*`, `widgets/dashboard/`, `src/skills/sales-dashboard/SKILL.md`, `test/dashboard.test.ts`, `test/forecast.test.ts`, `tests/tenancy/dashboard.test.ts`.
- Changed: `src/widgets.ts` (dashboard widget, new descriptions), `src/server.ts` (register; version 1.1.0, also in `package.json`), `src/skills.ts`, `src/skills/monthly-sales-review/SKILL.md`, the four widgets, `evals/widgets.json` and `evals/tool-choice.json` (new intents), `CHANGELOG.md`.
- `scripts/check-architecture.sh` rules stay as they are: the new tools reach the database only through the tenant module.

## Verification

- `npm run typecheck`, `npm run check:architecture`, `npm test` on `step-19-dev` (the full suite, with new tests: panel schema refuses unknown kinds and over-long lists; each panel returns only the caller's company; the draft panel reads only the caller's own Durable Object; the forecast is labelled and refuses too little data).
- `npm run preview:widgets` to see every component in light and dark.
- Prompt 5: 20 prompts with the expected tool and widget, run by hand in claude.ai and ChatGPT after a deploy (asked first), results in `evals/`.
