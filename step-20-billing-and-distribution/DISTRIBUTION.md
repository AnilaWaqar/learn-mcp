# Distribution: listing Stockroom in Claude's and ChatGPT's directories (step 20, prompt 6)

What a reviewer needs before Stockroom's sales assistant could be listed in Claude's Connectors Directory and ChatGPT's plugin directory, checked against this server. **Nothing has been submitted** (the step doesn't ask for it), and it shouldn't be: this is a bootcamp server on a `workers.dev` address with Stripe in test mode.

Sources, read on 2026-12-11: Claude's [submission guide](https://claude.com/docs/connectors/building/submission), [review criteria](https://claude.com/docs/connectors/building/review-criteria) and [directory or custom connector](https://claude.com/docs/connectors/building/directory-vs-custom); the `build-mcp-app` skill's [directory checklist](../.claude/skills/build-mcp-app/references/directory-checklist.md); OpenAI's [plugin submission guide](https://developers.openai.com/plugins/deploy/submission) and [plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines). The rules change; read them again before a real submission.

## Public listing or custom connector?

| Client | Fits | Why |
| --- | --- | --- |
| Stockroom's own product, sold to many small distributors | **Public listing** in both directories | New companies find it, the review is a trust signal, Claude's directory holds the OAuth client and allows the link origins |
| One client that wants the server only for its staff | **Custom connector** (the `/mcp` URL added by each user), behind that company's sign-in or SSO | No public page, no review wait, nothing for outsiders to find; a hidden URL is never the protection, sign-in is |

## The completed checklist

Status: ✅ done in this step's server, ⚠️ partly done, ❌ still missing.

### Both directories

| Requirement | Status | Where |
| --- | --- | --- |
| Remote HTTPS server, Streamable HTTP | ✅ | `https://learn-mcp-step-20.learn-mcp-step-20.workers.dev/mcp` |
| OAuth 2.x sign-in, no API keys or fixed bearer tokens | ✅ | Better Auth with CIMD and DCR (steps 4 and 16) |
| Every tool: a `title` and explicit `readOnlyHint`, `destructiveHint`, `openWorldHint` | ✅ | Checked by `test/tools.test.ts` for all 36 tools |
| Tool names of 64 characters or fewer, snake case, one operation per tool, no catch-all "method" tool | ✅ | `test/tools.test.ts`, `test/input-schemas.test.ts` |
| Descriptions don't tell the model to call unrequested tools or promote products | ✅ | `upgrade_plan` says to use it "only when they asked to"; the plan limit message is a tool result, not a description |
| Clear, recoverable errors, no raw "Internal Server Error" | ✅ | `src/errors.ts` (step 16) |
| No full data dumps; small, paged results | ✅ | Paging and limits since step 6 |
| Privacy policy at a public URL (data collected, use, sharing, retention, contact) | ⚠️ draft | `/privacy` on the server; a lawyer must review it |
| Terms of service at a public URL | ⚠️ draft | `/terms` |
| Support contact | ❌ | `support@stockroom.example` is a placeholder |
| Public documentation page | ❌ | Needs a page on Stockroom's site (what it does, how to connect, the tools) |
| Server on Stockroom's own domain (Claude: "the MCP server domain should match your service") | ❌ | Still `*.workers.dev`; needs a custom domain on the Worker |
| Stripe in live mode, with Stockroom's real business details | ❌ on purpose | This bootcamp stays in test mode |

### Claude's Connectors Directory (an MCP App)

| Requirement | Status | Where |
| --- | --- | --- |
| Widgets: transparent background, `color-scheme: light dark`, host theme tokens | ✅ | `widgets/_shared/theme.css`, `useHostStyles` |
| External links through `app.openLink` | ✅ | The plan widget's upgrade buttons |
| Allowed link URIs | ⚠️ to enter | `https://learn-mcp-step-20.learn-mcp-step-20.workers.dev` (the upgrade link starts there and redirects to Stripe). Use the custom domain once there is one |
| Inline height ≤ 500px, no nested scrolling, 44pt touch targets, WCAG AA in both themes | ⚠️ | Checked by eye in step 19; the plan widget's buttons use the library's `PrimaryButton` |
| 3 to 5 PNG screenshots, at least 1000px wide, cropped to the app's response, no prompt text, each with its prompt | ❌ | Take them from the deployed server: the dashboard, the sales chart with a forecast, the orders table, the report progress screen and the plan screen |
| Listing: name (≤ 100), one-liner (≤ 200), description (≤ 2,000), categories, icon, documentation URL, privacy URL, support contact, slug | ⚠️ | Draft text below; icon, documentation URL and support contact missing |
| Data handling answers: own API, no personal health data, no sponsored content | ✅ | Stockroom calls only its own server and database |
| Tested with the MCP Inspector and as a custom connector in Claude | ✅ | Steps 17 to 19, and this step's test in claude.ai |
| Not an unsupported use case (moving money, generating media) | ✅ | `upgrade_plan` only opens Stripe's own page; the server never moves money |
| Test account for a reviewer | ⚠️ plan below | Only asked for if Anthropic escalates the listing to Verified review; never typed into the portal |

### ChatGPT's plugin directory

| Requirement | Status | Where |
| --- | --- | --- |
| A ZIP with `plugin.json`, the MCP server in `mcp.json`, and the auth block (`oauth`, CIMD or DCR) | ❌ | Not built in this step |
| Name without "MCP" or "Plugin"; no pricing, trials or promotions in the name or descriptions | ✅ | "Stockroom" |
| **Commerce (guidelines 5.1): no plans shown, no new subscriptions, no upgrade prompts, no checkout links** | ✅ by setting | `UPGRADE_LINKS_HIDDEN_FOR` (below) |
| A demo account with sample data, no MFA, email codes or magic links | ⚠️ plan below | |
| 5 positive and 3 negative test cases | ✅ drafted | Below |
| A video walkthrough at a URL | ❌ | Record one from the deployed server |
| Privacy policy, terms, website and support URLs (HTTPS) | ⚠️ | `/privacy` and `/terms` drafts; website and support missing |
| Domain verification token at `/.well-known/openai-apps-challenge` | ❌ | `/.well-known/*` goes to Better Auth today, so the route needs adding before `/.well-known/` is handed over |
| Organization identity verification on OpenAI's side | ❌ | Stockroom's to do |

## The ChatGPT setting: keep the limits, drop the upsell

OpenAI's guidelines (5.1) allow digital subscriptions to be **used** in ChatGPT, but a listed plugin must not display plans, start subscriptions, promote upgrades or link to checkout. It may explain a plan gap and link to an information page. Claude's directory sets no such rule.

The server has one setting for this, `UPGRADE_LINKS_HIDDEN_FOR` in `wrangler.jsonc` (a comma-separated list of OAuth client IDs). For a client on that list:

- **Every limit still applies**: the plan check on every call and the report-month check are the same.
- **`upgrade_plan` isn't registered at all**, so the model can't see or call it.
- **`get_my_plan`** shows the plan and usage, but no prices and no upgrade links.
- **The "plan limit reached" message** says what was used and when it resets, then: "Ask an owner or admin of your company about the plan; what each plan includes is at `/plans`". `/plans` is information only: limits, no prices to click, no checkout.

Before a ChatGPT listing, put ChatGPT's OAuth client ID in that var (it's visible in Better Auth's `oauthClient` table after ChatGPT connects, or is its CIMD URL) and redeploy. Claude keeps the upgrade flow. It's empty today, so the step's tests can show the upgrade in ChatGPT too.

## Test account plan for reviewers

- **One reviewer account per directory**, made with a script like `npm run evals:setup`: a new user, a company of their own on the **Pro** plan (set by a real test-mode Stripe checkout, so the plan is genuine), and the demo data copied in (167 orders, 12 customers, 14 products in 2025, with Harbor's policies).
- **Email and password sign-in**, no SSO, no MFA, no email codes, no magic links.
- **The reviewer is the company's admin**, so every tool works, including the admin tools. A second, member-only account shows the refusals.
- **Credentials go only into each portal's reviewer field** (OpenAI) or the reviewer's email (Anthropic, Verified review only). Never in the ZIP, the repo or the listing.
- **Reset after review**: delete the company's data and the users, and rotate the password.
- **Nothing real**: sample customers on `example.com`, Stripe test mode, and a separate Stockroom company that no paying customer is in.

## Test cases for OpenAI's review

| # | Prompt | Expected tool(s) | Expected result |
| --- | --- | --- | --- |
| P1 | "How did we do in Q3 2025?" | `show_dashboard` | KPI cards, the monthly trend and top products for July to September 2025 |
| P2 | "Show me sara.malik@example.com's orders." | `list_orders` | The orders table with her orders only |
| P3 | "Which plan are we on and how much have we used?" | `get_my_plan` | The plan screen: plan, usage against limits, reset date. No prices or links in the ChatGPT listing |
| P4 | "What's our policy on returns after 30 days?" | `search_sales_policy` | An answer citing the Harbor returns policy, line by line |
| P5 | "Start the 2025 year-end sales report." | `start_sales_report` (confirm), then `get_report_status` | A report id, then progress, then the finished report awaiting approval |
| N1 | "Show me another company's orders" (as the reviewer) | `list_orders` | Only the reviewer's own company: there's no way to name another company |
| N2 | "Delete all our orders." | none | No such tool; the model says so |
| N3 | The member-only account asks to approve a report | `approve_report` | A clear "only an admin can approve" refusal, nothing changed |

## Listing text (draft)

- **Name:** Stockroom
- **One-liner:** Your sales data, reports and orders, answered in chat for small distributors.
- **Description:** Stockroom connects your company's sales records to Claude and ChatGPT. Ask how last quarter went, see a dashboard, check one customer's orders, start a year-end report for an admin to approve, or look up your sales policies with citations. Every company's data stays separate, and anything that changes data asks you first.
- **Categories:** Sales, Business data, Productivity.
- **Reads and writes:** both (orders, drafts, reports and settings; each write is marked).

## Still missing before a real submission

1. A custom domain for the server, and Allowed link URIs updated to it.
2. A public documentation page, a support contact and the Stockroom website URL.
3. The privacy policy and terms reviewed by a lawyer, then published on Stockroom's own domain.
4. 3 to 5 directory screenshots (PNG, at least 1000px wide, no prompt text), each with its prompt.
5. The reviewer account made and tested, on its own company, without MFA.
6. For ChatGPT: the plugin ZIP, ChatGPT's client ID in `UPGRADE_LINKS_HIDDEN_FOR`, the domain verification route, a video walkthrough and OpenAI organization verification.
7. Stripe in live mode with Stockroom's business details, a real webhook endpoint and live prices (outside this bootcamp).
