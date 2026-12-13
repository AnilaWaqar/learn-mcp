# Changelog

What changed for the people who use the server, newest first. Step 18's `RELEASE.md` says how versions are numbered. Cloudflare's version IDs say which upload each release was.

## Unreleased

Nothing yet.

## 1.2.0 (2026-12-11, step 20)

Plans and billing: 36 tools and 6 widgets. Stripe in test mode only.

- **Three plans** (Free, Pro $29, Team $99 a month) with monthly limits on tool calls and report-months (BILLING.md). Every company starts on Free.
- **Every tool call is checked against the company's plan** and counted in one Durable Object per company. Past the limit, a call is refused with what was used, when it resets and an upgrade link that opens outside the chat.
- **`get_my_plan`** and the **My plan** widget: plan, usage and, for owners and admins, upgrade buttons that open Stripe Checkout in the browser. No checkout in the widget.
- **`upgrade_plan`** (owners and admins): opens Stripe Checkout through a URL-mode elicitation, or a plain link for other clients. The plan changes only when Stripe's webhook confirms it.
- **Sales reports** use 12 report-months a year, and ask first when that's 10% or more of the month's limit.
- **Background work stops** if the company's plan drops while a report or import is queued.
- New pages: `/billing/webhook`, `/billing/upgrade`, `/billing/done`, `/privacy`, `/terms`, `/plans`. New Neon migration `0018_billing.sql`.

## 1.1.0 (2026-12-11, step 19)

The generative UI dashboard: 34 tools and 5 widgets.

- **Added:** `show_dashboard`, one screen the model composes from 1 to 4 approved panels (headline numbers, trend, ranking, orders, forecast, the user's draft and imports, the company's reports), with buttons to switch the period.
- **Added:** `get_sales_forecast`, a straight-line estimate of the next 1 to 6 months, always labelled as an estimate. It refuses with fewer than 6 months of sales.
- **Added:** the `sales-dashboard` skill, which maps everyday questions to the right tool and panels.
- **Changed:** `monthly-sales-review` (1.3.0) now uses one `show_dashboard` call; clients ask the user to approve the new version.
- **Changed:** the four screens are rebuilt from one widget library (KPI card, table, chart, form, report). Their tools and data are the same.
- **Server and clients:** after the deploy, use "Refresh tools" in ChatGPT so it sees the two new tools.
- **Database:** nothing to undo. No migration; the schema is step 18's.

Production `cee8ec59-6a70-47ff-be42-c18e0332c770` (step 19 has no staging), then `c3c4e32d-32be-4766-acba-c880c6a58221` the same day: the `view_draft`, `get_import_status` and `show_dashboard` descriptions now send a draft-and-import question (or an import question with no id) to one dashboard. Then `0292e29d-2a4e-4a7d-9e30-ff511d497d1c`: the `show_dashboard` and `get_sales_forecast` descriptions keep the draft panel in a morning overview and put an outlook in the dashboard's forecast panel. Not committed yet.

## 1.0.0 (2026-12-09, step 18)

The first production release: 32 tools and 4 widgets, carried over from step 17.

- **Added:** separate staging and production servers, each with its own databases, cache, queues and secrets.
- **Added:** a pipeline that tests every push, checks staging (smoke test, cross-tenant suite, evals) and waits for a person before production.
- **Changed:** the server has a new address, so clients connected to step 17 connect again.
- **Database:** nothing to undo. The schema is step 17's.

Commit `29b9000`. Production `fde9dcf1-8221-4e8b-b63e-1552b0a18bd9`, staging `27c68484-ed39-4d1a-b595-38ab560c7e9d`.
