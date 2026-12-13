# Step 20 notes: Plans, usage limits and directory listing

**Live server:** https://learn-mcp-step-20.learn-mcp-step-20.workers.dev/mcp

This is the step 19 server (34 tools, 5 widgets), copied to become step 20's paid product: three plans, a usage check on every tool call, Stripe Checkout in test mode, and the material for the Claude and ChatGPT directories. It now has 36 tools and 6 widgets (version 1.2.0, `CHANGELOG.md`).

## Prompt 1: the copy and the resources (2026-12-11 to 2026-12-13)

### The copy

- **Copied** step 19's git-tracked source and config (221 files). **Not copied:** the bootcamp's `README.md`, `NOTES.md`, the screenshots, `node_modules/`, `.wrangler/`, `dist/` and every `.dev.vars*` file. `evals/dashboard-results.*` came along as step 19's baseline, because `test/dashboard-evals.test.ts` reads it.
- **Every `step-19` name became `step-20`:** Worker, package, server name, queues, Workflow, env-file and branch names, the CI workflow (`.github/workflows/step-20-ci.yml`). The migration files were left as they are (their checksums are recorded in each database).
- **`compatibility_date` is 2026-12-11** (UTC), the day the step was created.
- **Fresh secrets:** a new `.dev.vars` (step-20-dev) and `.dev.vars.step-20` (production), each with its own generated `BETTER_AUTH_SECRET`, `CONFIRM_STATE_KEY`, `BILLING_LINK_KEY` and `stockroom_app` password. Only the Neon owner's password was taken from step 19's git-ignored files, with my OK. The Stripe test key was pasted in by me.

### A fourth Cloudflare account (my decision, 2026-12-13)

The account that hosts steps 16 to 19 had all 10 of the free plan's Hyperdrive configs in use, and so did the one for steps 1 to 10. I kept every earlier step live (they are still being graded) and made a new free Cloudflare account for steps 20 and 21, as `docs/costs-and-cleanup.md` ("Use a second Cloudflare account") allows. That is why this step's URL is on a different workers.dev subdomain. Steps 18 and 19 were checked after the deploy and still answer.

| Account | Steps |
| --- | --- |
| `anilawaqar101.workers.dev` | 1 to 10 |
| `anilawaqar-mcp.workers.dev` | 11 to 15 |
| `stockroom-fde.workers.dev` | 16 to 19 |
| `learn-mcp-step-20.workers.dev` | 20 (and 21) |

Some step 20 resources (a D1 database, a KV namespace and 6 queues) were created in the steps 16 to 19 account before it ran out of Hyperdrive room. They are unused. They stay there until I decide whether to delete them.

### Resources (new account)

| Resource | Name | ID |
| --- | --- | --- |
| D1 (5 auth migrations applied) | `learn-mcp-step-20-auth` | `e37c45ab-652e-469b-88ff-dea610b3c267` |
| KV | `learn-mcp-step-20-cache` | `c4f90fc2d0fe4e2d92d696f4fd0b900f` |
| Hyperdrive, shared (`neondb`), caching off | `learn-mcp-step-20` | `ee2f5ff936724423b084305f8a7c80d5` |
| Hyperdrive, dedicated (`tenant_dedicated_1`), caching off | `learn-mcp-step-20-dedicated-1` | `71a60be46a244839a84c8cad60f9f3a1` |
| Queues | `learn-mcp-step-20-{order-imports,events,audit}` and their `-dlq` | |
| Durable Objects | `UserState`, and new `CompanyUsage` (migration tag `v2`) | |
| Neon branches (project `learn-mcp-4`) | `step-20` from `step-19`, `step-20-dev` from `step-19-dev`, auto-delete never | |
| Stripe (test mode, its own sandbox) | Pro `price_1Um1JBRcLnaGiwuDIPdfY17W`, Team `price_1Um1JCRcLnaGiwuDWJoBgpOL`, webhook `we_1Um1OxRcLnaGiwuDZqFtkWEG` | |

## Prompt 2: the plans (2026-12-11)

`BILLING.md` has the design. In short:

| Plan | Price | Tool calls a month | Report-months a month |
| --- | --- | --- | --- |
| Free | $0 | 1,000 | 12 |
| Pro | $29 | 20,000 | 120 |
| Team | $99 | 100,000 | 600 |

- **Where the check goes:** at the start of every tool call, in the server, in one `CompanyUsage` Durable Object per company (`org:<orgId>`). It checks and counts in one step, so twenty calls at once can't pass the limit. `get_my_plan` and `upgrade_plan` are never counted, so a company at its limit can still see its plan and upgrade.
- **Where payment happens:** outside the chat, on Stripe's Checkout page. The server never sees a card.
- **Source of truth:** Neon's `company_plans`, changed only by Stripe's signed webhook. The Durable Object keeps a copy, so the per-call check needs no database query.

## Prompt 3: Stripe (2026-12-11 to 2026-12-13)

- `src/stripe.ts` creates Checkout sessions (test-mode keys only, anything else is refused) and verifies webhook signatures on the raw body (HMAC-SHA256, 5-minute tolerance, constant-time compare).
- `src/billing-checkout.ts`: only an owner or admin starts a checkout. The session is recorded against the company in Neon (`billing_checkouts`) and in the tenant catalog's `stripe_lookup` (D1) before its URL is handed out.
- `src/billing-webhook.ts`: finds the company from our own record (the narrow `stripe_lookup`: one session or subscription id gives one company), never from the event's metadata. It then checks under row-level security that the company's own rows hold the same id, stores the event id once (`billing_events`), and ignores an event older than the plan change already applied.
- **A design change found by the tests.** My first version did the lookup with two `SECURITY DEFINER` functions in Neon (migration 0018). Step 07's cross-tenant matrix refuses any such function, because it reads past row-level security. Rather than weaken that rule, migration `0019_billing_no_definer.sql` drops them, and the lookup moved to D1, beside the tenant catalog (`auth-migrations/0005_stripe_lookup.sql`).
- **Secrets:** `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `BILLING_LINK_KEY` are Wrangler secrets, read in one file each (architecture rule A3).

## Prompt 4: the check on every call (2026-12-11)

- `src/plan-meter.ts` wraps every tool. Past the limit, the call is refused with a recoverable message: what the plan includes, what was used, when it resets (UTC), and an upgrade link that opens outside the chat (only for owners and admins; a member is told to ask one).
- **`get_my_plan`** and the **My plan** widget: the plan, usage bars and, for admins, upgrade buttons that open the link in the browser (`app.openLink`). There is no checkout inside the widget.
- **`upgrade_plan`:** returns `input_required` with a URL-mode elicitation that opens Stripe Checkout. Clients without URL elicitation get the plain link. The plan changes only when the webhook says so.
- **A year-long report** uses 12 report-months. When that is 10% or more of the month's limit, a form-mode elicitation says how much it uses before it starts (the sealed `requestState` from step 16).
- **Background work re-checks the plan:** a queued report or import records the plan it started on and stops at its next run-time check if the company has dropped to a lower plan since.

## Prompt 5: the billing tests (2026-12-13)

`test/billing.test.ts` and `tests/tenancy/billing.test.ts`, run against `step-20-dev`:

1. A member who isn't an owner or admin can't upgrade, and a leaked upgrade link answers 403. ✅
2. A session recorded for company A changes only A's plan, even when its metadata and `client_reference_id` name B. ✅ (both on the shared tier and for a dedicated-tier company)
3. The same event delivered twice, even at the same moment, changes the plan once. ✅
4. An older event arriving after a newer one doesn't undo it. ✅
5. Twenty tool calls at once with five left: exactly five pass, and another company is unaffected. ✅
6. A cancellation while a report and an import are queued stops both at their next run-time check. ✅

**Full suite on 2026-12-13:** `npm test` 59 files, **834 of 834 tests passed** (with the cross-tenant suite on both tiers). `npm run typecheck` and `npm run check:architecture` (A1 to A4d) pass.

## Prompt 6: the directory submissions (2026-12-11)

`DISTRIBUTION.md` has the decision (custom connector for now, public listing later), the completed checklists for both directories, the privacy and terms drafts (served at `/privacy` and `/terms`), the reviewer test-account plan, OpenAI's test cases, the listing text and what is still missing. A ChatGPT listing would set `UPGRADE_LINKS_HIDDEN_FOR` to ChatGPT's OAuth client ID: the limits stay, but the upgrade link, `upgrade_plan` and the plan buttons are gone (OpenAI's section 5.1).

## Prompt 7: deploy and test (2026-12-13)

- **Deployed** `learn-mcp-step-20` (version `616466df-a080-4fdc-82b4-3e783afbb447`). The 5 secrets were sent with `npm run secrets:put`, never printed.
- **Checks on the live server:** `/plans`, `/privacy` and `/terms` answer 200; `/mcp` without a token answers 401; an unsigned webhook is refused.
- **Smoke test** (`npm run smoke`): signed in through OAuth, listed 36 tools, and `list_orders` read the eval company's orders.

- **Migration 0019 on production:** `npm run db:migrate:production` applied `0019_billing_no_definer.sql` to both tenant databases on the `step-20` branch (shared and dedicated).

### The walk-through in Claude (claude.ai web, Sonnet 5.5, 2026-12-13)

One company, starting on Free. The step 18 and step 19 connectors were switched off in the chat, so only `learn-mcp-step-20` answered.

1. "Which plan is our company on…?" → `get_my_plan` showed the **My plan** widget: Free, 0 of 1,000 tool calls, 0 of 12 report-months, with an **Upgrade to Pro** button. ✅
2. "Start a sales report for the year 2025." → the server first asked in a form: *a 1-year report uses 12 of your 12 report-months (100%)*. I typed BUILD and the report ran (167 orders, USD 24,889.74). ✅
3. "Now start a sales report for the year 2024." → **refused**: all 12 report-months used, resets on 1 January 2027 (UTC), upgrade link to Pro. Nothing was started. ✅
4. "Upgrade our company to the Pro plan." → `upgrade_plan` opened **Stripe Checkout (Sandbox)** outside the chat. I paid with Stripe's test card myself.
5. The webhook applied `checkout.session.completed`. "Which plan are we on now?" → **Pro**: 20,000 tool calls and 120 report-months, subscription active. ✅

Screenshots: `claude.png` (the limit reached, and Pro after the upgrade).

### The walk-through in ChatGPT (chatgpt.com web, custom MCP server, 2026-12-13)

- Added as a custom MCP server, `learn-mcp-step-20` (OAuth), signed in as the **same company** as in Claude (the browser was still signed in to the server).
- To start again from Free, I **cancelled the test subscription in the Stripe dashboard (Sandbox)**. The webhook applied `customer.subscription.deleted` and the company went back to Free, with this month's 12 report-months already used.

1. `@learn-mcp-step-20` "Which plan is our company on…?" → the widget: Free, report-months **12 of 12 (100%)**, subscription canceled. ✅
2. "Start a sales report for the year 2024." → **refused**: "reached its Free-plan report limit… Nothing was started", resets on 1 January 2027, upgrade link. ✅
3. "Upgrade our company to the Pro plan." → ChatGPT asked to allow `upgrade_plan`, then "Checkout ready" with **Continue to Stripe Checkout**. I paid with the test card myself.
4. The webhook applied a second `checkout.session.completed`. "Which plan are we on now?" → **Pro**, 12 of 120 report-months, subscription active. ✅

Screenshots: `chatgpt.png`.

**What the run showed.** The plan and usage live on the server per company, so both clients saw the same counts (12 report-months used in Claude were still used in ChatGPT). The billing events table shows exactly three events for the company, each applied once: checkout, cancel, checkout.

## Reflection

**What I learned**

- Limits must be checked server-side for every tool call to ensure consistent usage across Claude and ChatGPT.
- Subscription plans change only after Stripe verifies a signed webhook.

**What was hard**

- SECURITY DEFINER caused cross-tenant test failures, so I moved the lookup to D1 instead of weakening security.

**What I will learn next**

- Stripe Customer Portal for managing company subscriptions.
