# Billing design (step 20, prompt 2)

The design for charging companies for the Stockroom sales server: three plans, a check of the plan on every tool call, usage counted per company, and payment on Stripe's own pages. It follows book lesson 17.9 (value on the server, a plan check on every call, payment outside the AI) and lesson 20.15's "Where does the check of who has paid go?" (on the server, and no screen holds a checkout).

**Stripe runs in test mode only.** The Worker and the scripts refuse any Stripe key that doesn't start with `sk_test_` or `rk_test_`.

## What the server costs to run, and so what to charge for

Most of the cost of a call is the database and Worker time behind it, and a few tools cost far more than the rest:

| Work | What it uses | Rough cost to us (estimate) |
| --- | --- | --- |
| A tool call (list, summary, dashboard, draft) | 1 Worker request, 1 to 3 Neon queries through Hyperdrive, 1 Durable Object call, 1 audit queue message | A fraction of a cent: Workers Paid is $5 a month with 10 million requests included, and Neon bills compute time, which a busy company keeps awake |
| A sales report | A Workflow run that reads every order of each year in pages | About a month of a company's ordinary calls per year covered, in Neon compute |
| A search by meaning | One bge-m3 embedding on Workers AI | Counted by Workers AI's daily allowance, then billed per Neuron |

Prices: [Workers](https://developers.cloudflare.com/workers/platform/pricing/), [Neon](https://neon.com/pricing), [Workers AI](https://developers.cloudflare.com/workers-ai/platform/pricing/). The numbers are estimates for planning, not quotes: re-check them before charging a real client.

So the plans limit two things, both per company per calendar month (UTC):

- **Tool calls**: every tool call counts 1, except `get_my_plan` and `upgrade_plan` (a company over its limit must still see its usage and be able to upgrade).
- **Report-months**: a sales report counts 12 for each year it covers, so a one-year report is 12 and a three-year report is 36. These are the expensive jobs, so they have their own limit.

## The three plans

| Plan | Price (test mode) | Tool calls a month | Report-months a month | Who it's for |
| --- | --- | --- | --- | --- |
| **Free** | $0 | 1,000 | 12 (one one-year report) | Trying Stockroom: one person, a few weeks of light use |
| **Pro** | $29 a month | 20,000 | 120 | A small distributor: a few reps using it every day |
| **Team** | $99 a month | 100,000 | 600 | A larger company with several teams and yearly reports for each |

- The limits are set so that even a company using all of its plan costs well under its price, leaving room for support and the free plan.
- Every company starts on Free. There is no trial. A company moves up only when Stripe's webhook says a payment succeeded, and back to Free when the subscription is cancelled or stops being paid.
- The limits live in one table in `src/plans.ts`, so changing a price or a limit is one change.

## Where the plan is checked: on every call, on the server

1. **Before any tool runs.** `src/plan-meter.ts` wraps `server.registerTool` once in `createServer` (like the rate limit in `src/write-limit.ts`), so no tool can be added without the check. It asks the company's usage counter for one tool call.
2. **The counter is a Durable Object named from the company ID alone** (`org:<orgId>`, built by `tenantObjectName(tenant, "company")`): `CompanyUsage` in `src/company-usage.ts`. One object per company handles one request at a time, so twenty calls at the same moment are counted one after another and can't pass the limit together. One company's calls never touch another company's object.
3. **The object also holds the company's current plan**, copied there by the Stripe webhook after the plan is saved in Neon. Neon (`company_plans`) stays the source of truth; the object's copy lets the check cost no database query. A plan copy carries the Stripe event's time, and an older copy never replaces a newer one.
4. **When the limit is reached**, the call is refused before the tool runs and isn't counted. The message says which limit, how much was used, when it resets (1st of next month, UTC) and gives an upgrade link that opens outside the chat (below). A member who isn't an owner or admin is told to ask one.
5. **An expensive action asks first.** A sales report that would use 10% or more of the month's report-months asks the person with a form-mode elicitation that states the share ("This report uses 12 of your 12 report-months this month, 100%"). Clients without elicitation get the step 16 two-call confirmation instead.
6. **Background work re-checks the plan at run time.** A report or import records the plan it was started on. The report Workflow and the import queue consumer read the company's current plan from its usage object (the copy in step 3, kept in step with Neon by the webhook and by `get_my_plan`) before each write; if the company has moved to a lower plan since (a cancellation), they stop with a clear reason instead of finishing on a plan the company no longer has.

## How payment happens: outside the chat

- **`upgrade_plan`** (owners and admins only): the server creates a Stripe Checkout session for the signed-in company and records its ID against the company in Neon (`billing_checkouts`). It answers with a **URL-mode elicitation** that opens Stripe's Checkout page, so card details never pass through the chat, the model or the server. A client without URL elicitation gets the plain link instead.
- **The upgrade link in a limit message** is a link to this server, `/billing/upgrade`, with a short sealed token (company, person, plan, 24-hour expiry). Opening it checks the token, re-checks in D1 that the person is still an owner or admin, creates the Checkout session as above, and redirects to Stripe. Nothing is charged by opening it.
- **The widget** (`get_my_plan`) shows the plan and usage bars only. It has no checkout and no card field; at most it shows the same link, which the host opens outside the widget.
- **The plan changes only when Stripe's webhook says so** (`POST /billing/webhook`), never because the model or the user says they paid.

## The webhook

- Verifies Stripe's signature on the raw body with the webhook secret (`STRIPE_WEBHOOK_SECRET`), within 5 minutes of its timestamp, before it parses anything.
- Finds the company from **our own record**: the Checkout session ID stored when the session was created (`checkout.session.completed`), or the subscription ID stored when that session completed (`customer.subscription.updated` and `.deleted`). Never from the event's metadata or anything the client sent.
- The webhook has no signed-in user, so forced row-level security hides those records. It finds the company with one narrow lookup in the tenant catalog: D1's `stripe_lookup` table (`auth-migrations/0005_stripe_lookup.sql`), which the server writes when it creates the session (and when Stripe confirms the subscription), and which gives one company for one exact session or subscription ID. It routes to that company's database, checks under row-level security that the company's own billing rows hold the same session or subscription, then changes the plan inside that company's transaction (`forTenant`). A first version used two `SECURITY DEFINER` functions in Neon instead; the step 07 matrix refuses any such function, so migration `0019` removed them.
- **Each event once:** its ID is stored in `billing_events` in the same transaction as the change, so a repeated delivery changes nothing.
- **Never backwards:** an event older than the plan change already applied (Stripe's `created` time) is recorded and ignored.
- Answers 200 for events it doesn't use, 400 for a bad signature, and 500 when the database fails, so Stripe retries.

## Settings

| Name | Kind | What it is |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | Secret | Test-mode key, read only in `src/stripe.ts` |
| `STRIPE_WEBHOOK_SECRET` | Secret | The webhook endpoint's signing secret, read only in `src/stripe.ts` |
| `BILLING_LINK_KEY` | Secret | Seals the upgrade link's token, read only in `src/billing-link.ts` |
| `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM` | Var | The test-mode price IDs `npm run stripe:setup` prints |
| `UPGRADE_LINKS_HIDDEN_FOR` | Var | OAuth client IDs (comma-separated) that get the limits but no upgrade link or prices: for a ChatGPT directory listing (DISTRIBUTION.md) |

## Tests (prompt 5)

`test/billing.test.ts` and `tests/tenancy/billing.test.ts`: a member can't upgrade; a session recorded for company A can't change company B's plan, even when its metadata names B; a repeated event changes the plan once; an older event after a newer one doesn't undo it; twenty calls at once can't pass the limit; a cancellation stops a queued report and import at their next run-time check.
