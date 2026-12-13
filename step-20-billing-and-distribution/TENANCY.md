# Tenancy decision record: Stockroom sales server

**Status:** decided (step 7, prompt 2). The plan at the end is put into practice by prompts 3 to 7, and the test results are recorded here in prompt 7. **Brought up to date in step 16** (prompt 6): see "Step 16: security hardening" below; where an older section disagrees with it, the step 16 section is current.

## The situation

Stockroom is signing many small distributors on a shared plan, and one large retailer that insists on its own database and its own sign-in. One deployment of this MCP server must serve all of them, and a single leak between two companies would end Stockroom's business.

Where we start (steps 4 to 6):

- The company (`org_id`) comes only from the verified access token, chosen when the user connects. No tool takes a company or user ID.
- Membership and role are re-read from D1 on every request (`resolveCaller` in `src/identity.ts` then; `resolveTenant` in `src/tenant.ts` since step 7), so a removed member is refused with a 403 and a demoted admin loses admin tools on the next call.
- Every business row in Neon carries `org_id`. Row-level security is enabled and **forced** on all five business tables. The policy compares `org_id` with `current_setting('app.tenant_id', true)`, and `forTenant` sets that for one transaction only. The Worker connects as `stockroom_app`, which has no `BYPASSRLS`.

## The three ways to keep companies' data apart

| | **Shared tables + RLS** ("pool") | **Schema per company** ("bridge") | **Database or Neon project per company** ("silo") |
| --- | --- | --- | --- |
| **How it works** | One set of tables. Every row carries `org_id`, and Postgres filters every query to the company set for the transaction. | One Postgres schema per company (`acme.orders`, `bolt.orders`). The connection's `search_path` picks the company. | Each company gets its own database, or its own Neon project with its own compute. The connection string picks the company. |
| **Isolation** | Logical. Strong when RLS is forced and the app role can't bypass it, so a forgotten `WHERE` still returns only the caller's rows. One wrong policy affects everyone. | Logical. Depends on `search_path` being right on every pooled connection; a slip reads another schema. No better than RLS in practice. | Physical. A query can only reach the database it connected to. The strongest guarantee, and the easiest to explain to an auditor. |
| **Cost** | Lowest: one database, one compute, one Hyperdrive config. | About the same as many databases to run (Neon's guide), with none of the extra isolation. | Highest per company: one database and Hyperdrive config each. On Neon, idle projects scale to zero, so a quiet tenant costs little; plans cap the number of projects (Launch 100, Scale 1,000). |
| **Migrations** | Run once. | Run once per schema; thousands of schemas strain the system catalog. | Run once per database, so we need a script that loops over every tenant database and records each one's version. |
| **Noisy neighbours** | One company's heavy queries slow everyone. Needs per-company limits. | Same as shared: one compute. | None with a separate Neon project, which has its own compute that scales on its own. (A second database inside the same project still shares compute.) |
| **Backups and restore** | Whole-database only. Restoring one company means a careful partial copy. | Per schema with `pg_dump`, but point-in-time restore is still whole-database. | Per company: Neon point-in-time restore of one project touches no one else. |
| **Compliance and region** | All companies in one region. Hard to promise "your data is in country X". | Same as shared. | Each Neon project can live in its own region, which fits a contract that requires one. |
| **Offboarding** | `DELETE ... WHERE org_id = …` in every table, then prove zero rows remain. | `DROP SCHEMA`. | Delete the project or database. |

Sources: [Neon: multitenancy](https://neon.com/docs/guides/multitenancy), book lessons [19.7 Shared tables, or a database per company?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/) and [19.11 How does each company keep its own rules and data?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/), and [PostgreSQL: row security policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html).

The two sources lean in different directions, and both are right for their audience. Neon recommends a project per tenant where possible, because Neon makes many small projects cheap. The book recommends starting every company in shared tables and moving one out only for a written reason. For a product with many small distributors, the book's default is the better fit: most of them are tiny, and one migration run and one connection pool are worth more than physical isolation they never asked for.

## Decision

1. **Shared tier (default): shared tables with forced RLS.** Every company starts here. It is what steps 5 and 6 built, and it keeps migrations, costs and operations simple.
2. **Enterprise tier: a dedicated Neon database, ideally in its own Neon project.** A company moves here only for a written reason: a contract that requires its own database or region, its own backup and restore, or a size that would slow everyone else. Stockroom's large retailer is the first. It gets its own Hyperdrive config and binding. The same numbered migrations, the same tables and the same RLS policies apply there too, so a bug in the router still can't mix two companies inside one database.
   **What this bootcamp builds:** the dedicated database is `tenant_dedicated_1`, a second database on the step's own Neon branch (step-20-dev locally, step-20 in production), reached through its own Hyperdrive binding, `HYPERDRIVE_DEDICATED_1`. That shows everything the router has to do, at no extra cost. It still shares the branch's compute, so for a real enterprise client the same binding would point at a database in its own Neon project instead, which adds its own compute, region and restore. Only the Hyperdrive config changes, never the code.
3. **Not chosen: schema per company.** It costs about as much to run as separate databases, its isolation hangs on `search_path`, and it doesn't give per-company restore or region. It has no advantage here.

**Consequences we accept:**

- Shared-tier companies can slow each other down. Per-company rate limits and quotas come in step 11 (Durable Objects), and a company that outgrows the shared tier moves to its own database.
- Migrations now have to run against every tenant database, so we need a migration script that loops over all of them and stops on the first failure.
- The router becomes the one place that picks a database. If it's wrong, a company reaches the wrong database, so it gets its own cross-tenant tests (prompt 7). The dedicated database keeps RLS on as a second line of defence.

## Where this server touches company data

Every place below must take the company from the tenant context built from the token, never from tool input.

| Place | What it touches | How it gets the company today | Plan |
| --- | --- | --- | --- |
| `index.ts` → `resolveCaller` | Token claims, D1 `member` table | `org_id` claim from the verified token; role re-read from D1 on every request | Becomes the tenant module: resolves `{ orgId, userId, role, tier }` and a `requestId` once per request (prompt 3) |
| `describe_schema` | Neon catalog and row counts | `forTenant(caller.orgId)` + RLS | Goes through the tenant router (prompt 4) |
| `answer_business_question` | Sales rows | same | same |
| `compare_designs` | Staging and business tables | same; the staging table `staging.flat_sales` has no RLS, so it relies on `WHERE org_id` | same. Add RLS to the staging table, or keep it owner-only, so it doesn't rely on a filter alone |
| `list_orders` | Orders, paged | same | **Built in prompt 7.** The cursor is `<owner>.<position>`, where the owner part is a short hash of the company and user. A cursor from another company or person is refused (book 18.12, rule 4) |
| `get_sales_summary` | Sales rows | same | Router (prompt 4) |
| `create_order` | Inserts orders and items | same; RLS `WITH CHECK` refuses another company's `org_id` | Router (prompt 4) |
| `open_order_form` (**step 09**) | Customers (name, email) and products (name, price), at most 100 of each | `forTenant(caller.orgId)` + RLS, through the router | Read-only data for the OrderForm widget. The widget then calls `create_order` through the host with the user's own token, so the order takes the same path and checks as one the model creates |
| `show_dashboard` (**step 19**) | Sales rows, imports, sales reports, and the caller's own draft | One `inTenant` transaction for every database panel (RLS); the draft through `userStateFor(env.USER_STATE, ctx)` | Panels come from a fixed list in the schema and take no company or user. Imports are filtered to the caller (`user_id`), as in `get_import_status`; reports are the company's. `tests/tenancy/dashboard.test.ts` checks both inside one company and across companies |
| `get_sales_forecast` (**step 19**) | Revenue by month | `inTenant` + RLS | Reads only the caller's company's months; refuses with fewer than 6 |
| Plan check on every tool call (**step 20**) | The company's `CompanyUsage` Durable Object | Named `org:<orgId>` by `tenantObjectName(tenant, "company")` from the verified company | One counter per company: one company's calls never count against another's. The object also checks the caller's company on every method |
| `get_my_plan`, `upgrade_plan` (**step 20**) | `company_plans`, `billing_checkouts` (Neon) and the company's counter | `inTenant` + RLS | `upgrade_plan` needs the admin role read on this request; the Checkout session is recorded against the caller's company before its URL is handed out |
| Stripe webhook (**step 20**) | `company_plans`, `billing_checkouts`, `billing_events` | No user: one narrow lookup in the D1 tenant catalog (`stripe_lookup`: one Stripe session or subscription id gives one company, written by the server), then `forTenant` for that company, where the company's own rows must hold the same id | The company comes from our own record, never from the event's metadata. `test/billing.test.ts` and `tests/tenancy/billing.test.ts` |
| `list_company_members` (admin) | D1 `member` + `user` | `caller.orgId`, admin role checked per request | Unchanged; joined by `list_my_companies`, `invite_member`, `remove_member` (**built in prompt 5**) |
| Company settings (**built in prompt 5**) | Neon `company_settings` table, KV cache | n/a | One row per company under RLS; KV key `tenantKey(ctx, "settings")` = `org:<orgId>:settings`, cleared on update. A company with no settings row is a clear error, not a shared default (book 19.11) |
| Tenant catalog (new) | D1 `tenants` table (`org_id`, tier, database binding) | n/a | **Built in prompt 4.** It lives in D1 beside Better Auth's `organization` table, not in Neon: the catalog decides which Neon database to use, so it can't live inside one of them, and it's read in the same query as the membership check, so routing costs no extra round trip. No row means the shared tier |
| Logs (`console.error` in `errors.ts`, `index.ts`) | Error fields only | none: no company or request ID in the line | Each line gets `orgId`, `userId`, `requestId`, tool and outcome; never the token, inputs or results (book 18.12, rule 6) |
| Resources and prompts | none in this server yet | n/a | Any added later get the same tenant context; resource URIs never carry a company the caller could change |
| KV | none yet | n/a | Every key through `tenantKey(ctx, …)` |
| Durable Objects (**step 11**) | One `UserState` per person in a company (`src/user-state.ts`): draft order, rate-limit count | n/a | Named `org:<orgId>:user:<userId>` by `tenantObjectName(ctx)`, reached only through `userStateFor(env.USER_STATE, ctx)`; the object stores its owner on first use and refuses any other company or person |
| Queues, Workflows, tasks, events | later steps | n/a | The `TenantEnvelope` (`orgId`, `userId`, `requestId`), from step 12 on; handlers re-check membership and role before acting |

## Plan for the rest of step 7

1. **Tenant module (prompt 3).** `resolveTenant()` returns `{ orgId, userId, role, tier, requestId }`. Membership and role come from D1 on every request and the tier from the tenants table. Every handler receives this context. Helpers: `tenantKey(ctx, ...parts)`, `tenantObjectName(ctx)` and the `TenantEnvelope` type, with unit tests. Negative tests: a removed member's token, a demoted admin calling an admin tool, and a tool argument naming another company (refused by the schema, so it can't change anything).
2. **Tenant router (prompt 4).** A `tenants` table and `databaseFor(ctx)`, which returns the shared Hyperdrive client (with `app.tenant_id` set per transaction, as in step 6) or the enterprise company's own Hyperdrive client. Create the dedicated database, apply the same migrations to both, and add `npm run db:migrate:all`. No tool knows which tier it is using.
3. **Company tools (prompt 5).** `list_my_companies` (tells the user to reconnect to switch), `get_company_settings`, admin-only `update_company_settings`, `invite_member` and `remove_member`, with clear 403-style errors and the right annotations.
4. **Optional SSO (prompt 6).** Link one company's OIDC provider to its organization.
5. **Prove it (prompt 7).** `tests/tenancy/` with one shared-tier and one dedicated-tier company. It tries guessed order IDs, another company's cursor, KV keys, a query with its `WHERE` removed (RLS must still block it), naming a company the user doesn't belong to, and access after removal. Every attempt must fail. Results go in the section below.

## How the router works (prompt 4)

1. `resolveTenant` (`src/tenant.ts`) reads the membership and the catalog row in one D1 query and puts `tier` and `databaseBinding` in the tenant context.
2. `createServer` (`src/server.ts`) asks the router for `tenantDatabase(env, tenant)` once, and hands the sales tools only a `TenantRunner`: "run this work for my company". The tools never see the tier, the binding or a connection.
3. `hyperdriveFor` (`src/tenant-db.ts`) returns `env.HYPERDRIVE` for the shared tier. For a dedicated company it returns the named binding only if the name matches `HYPERDRIVE_DEDICATED_*` and really is a Hyperdrive binding. Otherwise it throws, and never falls back to another database.
4. `forTenant` then sets `app.tenant_id` for one transaction, exactly as in step 6, in whichever database was picked. RLS is on in both.
5. The catalog refuses bad rows itself: a dedicated company can't name `HYPERDRIVE`, a shared one can't name a dedicated binding, and a row needs a real company (foreign key).

**Migrations across every tenant database:** `npm run db:migrate:all` migrates `DATABASE_URL` (shared) and every `DATABASE_URL_DEDICATED_*`, one after another, and stops at the first failure. Production: `node --env-file=.dev.vars.step-20 scripts/migrate.ts --all`.

**Moving a company to its own database:** copy its rows into the dedicated database (as the owner), then add its catalog row. The next request goes there:

```sql
INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES ('<org id>', 'dedicated', 'HYPERDRIVE_DEDICATED_1');
```

Tests: `test/router.test.ts` checks the router, the catalog rules and, through `/mcp` with both real databases, that each company's data and new orders land only in its own database.

## Company settings, members and switching (prompt 5)

- **Settings** live in Neon, in `public.company_settings` (migration 0009): one row per company, with RLS forced like the business tables, in whichever database the company's tier uses. `get_company_settings` reads them through the KV cache under `org:<orgId>:settings` (built with `tenantKey`). `update_company_settings` (admin only) writes to Neon and then deletes the cached copy. A company with no row gets a clear "not set yet" error, never another company's or a shared default (book 19.11).
- **Members:** `invite_member` and `remove_member` are admin-only. Better Auth's own invite and remove endpoints need a browser session, which an MCP call doesn't have, so the tools check the caller's role themselves and then use the organization plugin's server-side `addMember` and Better Auth's database adapter. `invite_member` adds someone who already has an account. There's no email sending yet, so it doesn't invite strangers by email: it tells the model to ask them to connect once first. `remove_member` refuses to remove yourself or the last admin. The removed person is refused on their very next request, because membership is checked on every request.
- **Working in another company:** `list_my_companies` shows the caller's companies, without their IDs. No tool switches companies, because a token speaks for one company for its whole life. Someone in several companies sees a company picker (`/choose-company`) when they connect: Better Auth's `postLogin` step makes their choice the session's active company, and that company goes into the token. If they've since been removed from that company, sign-in falls back to the first company they still belong to.

Tests: `test/company.test.ts`.

## Per-company single sign-on (prompt 6, optional)

**What it does.** A company admin links their company's own OIDC identity provider (Okta, Microsoft Entra ID, Google Workspace...) to the company with Better Auth's SSO plugin (`npm run sso:register`, which calls `/api/auth/sso/register` as that admin; Better Auth refuses anyone who isn't an admin of that company). The provider is tied to the company (`organizationId`) and to an email domain. When someone connects the server from Claude or ChatGPT, the sign-in page offers "Sign in with your company account (SSO)": Better Auth finds the provider from their email's domain, sends them to it, checks the ID token it returns (signature against the provider's published keys, issuer, audience), and brings them back into the same OAuth request. The plugin's `organizationProvisioning` adds a first-time SSO user to the company as a **member**, and our `user.create` hook gives them no personal company, so they land in that company and nowhere else. Admins can promote them later.

**SSO proves who someone is, not what they may do.** The token still carries one company, chosen at sign-in, and every request still re-reads membership and role from D1. Removing an SSO user from the company with `remove_member` locks them out on their next call, even though their identity provider would still sign them in.

**How it differs from step 4's SSO prompt.** Step 4's optional prompt added SSO to *sign people in*: a provider not tied to any company, after which every new user got their own personal company, as with a password. Here the provider belongs to one company, so signing in through it *decides which company you join*, and only that company's admin can link it. The server also only talks to providers whose origin is listed in `SSO_TRUSTED_ORIGINS`, so a provider's settings can't make it fetch from anywhere else.

**When someone belongs to two companies:**

- *Staff who first signed in with SSO and are later added to another company* (with `invite_member`) belong to both. Each time they connect they see the company picker, and each token speaks for the one company they chose. Tested.
- *Someone who already has a password account with the same email* is **not** linked to the SSO identity automatically: the sign-in fails with "account not linked", and their account and companies are untouched. Otherwise any identity provider could claim anyone's email and walk into their account. To bring them in, an admin adds them with `invite_member` (they keep signing in with their password and pick the company), or the company proves it owns the email domain with the plugin's `domainVerification` option (a DNS record), after which Better Auth trusts that provider to link accounts. Tested.

**Trying it for real** needs a test identity provider (for example a free Okta developer account). The automated tests use a fake OIDC provider (`test/sso.test.ts`): its discovery document, its keys and its token endpoint, with the real Worker, Better Auth and MCP tools around it. They also check that a forged ID token is refused, and that an outsider or a plain member can't link a provider.

## Step 08: search by meaning under the same rules

Search by meaning adds no new way for one company to reach another's data (NOTES.md has the detail):

- **Data.** `policy_documents` and `policy_passages` carry `org_id` in every key, with row-level security forced (`USING` and `WITH CHECK`), exactly like the sales tables. The embedding sits on the same row as `org_id`, so a vector index can never return a passage first and check its company later. Product embeddings live on the `products` row, already under its policy.
- **Where the company comes from.** `search_sales_policy`, `find_products` and `add_policy_document` take no company, document owner or database: the company comes from the verified token, set per transaction by `forTenant`, and the tenant router picks the shared or dedicated database. A dedicated-tier company's passages live only in its own database.
- **Indexes.** With an HNSW index, Postgres would filter by company after picking candidates from every company; each search therefore turns on pgvector's iterative scan for its transaction, so a small company still gets its own three nearest rows.
- **Writes.** Only a company admin may add or replace a document (role re-checked on every request), and only in its own company: row-level security's `WITH CHECK` refuses anything else.

## Step 11: per-user state in Durable Objects

A Durable Object adds per-person state outside Neon, under the same rules (NOTES.md has the detail):

- **Name from the token only.** Each person in each company gets one `UserState`, named `org:<orgId>:user:<userId>` by `tenantObjectName`, from the company and user that `resolveTenant` took from the verified token. The tools reach it only through `userStateFor(env.USER_STATE, tenant)`; no tool takes an object name, a company or a user ID, so no tool input can pick another person's object.
- **Same user ID, two companies, two objects.** The company is part of the name, so a person who belongs to two companies has two separate objects, and the draft or rate limit in one never shows in the other.
- **A second lock.** The object stores its owner (`orgId`, `userId`) the first time it's used, and every method checks the caller is that owner. A name built any other way still can't read someone else's state: the object answers `not_your_state` and changes nothing.
- **Membership still checked first.** A removed member is refused by `resolveTenant` before any tool runs, so they can't reach their old object.

## Step 16: security hardening

What changed for tenancy in step 16 (SECURITY.md has every risk, its fix and its test):

- **The server now has 32 tools, 4 widget resources and the skills**, not the 12 tools above. Every tool still takes its company only from the verified token: `test/tenant-matrix.test.ts` and `tests/tenancy/data.test.ts` each have a coverage test that fails when a tool has no cross-tenant attempt, and both now include the three invitation tools.
- **Scopes per tool** (prompt 3). A token also carries scopes (`stockroom:read`, `stockroom:write`, `stockroom:admin`), checked before every tool and method. The role is still read from D1 on every request: a scope never makes someone an admin.
- **Joining a company needs the person's own yes** (prompt 5). `invite_member` only creates an invitation (Better Auth's `invitation` table) and answers the same way whether or not the email has an account. The invited person accepts it with `accept_invitation`, which they confirm themselves. The invitation is matched to the email of *their* account, never to tool input, so nobody can accept someone else's. This replaces "invite_member adds someone who already has an account" in the members section above.
- **Confirmations are bound to the company** (prompt 4). A sealed confirmation carries the company, user and app it was given to, and is refused anywhere else, including by another admin of the same company.
- **Authority right before each action** (prompt 5). The import checks membership and role before every row, event delivery before every member's webhooks, and the report Workflow before each step. Tests remove and demote someone in the middle of a run. The hourly sweep runs as `service:event-sweeper` with a read-only database transaction.
- **The audit log** (prompt 6, migration 0017). `public.audit_log` has `org_id` in its key and forced row-level security like every business table. The Worker writes a company's records only inside that company's transaction (the audit queue's consumer, `src/audit.ts`) and can't update or delete them. A record carries ids, the tool, the time and the outcome, never the arguments.
- **Logs.** The "Logs" row in the table above is now done: every tool call writes an `audit` log line with `orgId`, `userId`, `requestId`, the tool and the outcome, and error messages are masked (`redactSecrets`) before they are logged.
- **Rate limits per person, per company** (prompt 6). Reads, Workers AI searches, writes and the Tasks and Events methods are counted in the person's own `UserState` (`org:<orgId>:user:<userId>`), so one company's busy users can't use up another company's allowance.
- **The staging table** `staging.flat_sales` (the step 5 teaching spreadsheet) stays as it is, and this is a decision: it holds no company's data (no `org_id`; it is the demo spreadsheet every company compares against), `stockroom_app` can only read it, and only `compare_designs` reads it. It is outside the tenant guarantee because it belongs to no tenant. A real client's own data never goes there.

## Test results

**Step 08**, run on 2026-12-01 with `npm test` against the step-08-dev branch: **254 tests in 22 files, all passing**, the 179 below plus search by meaning. The cross-tenant suite now also covers search: a passage planted for a third company, worded exactly like the question, never comes back in either database; five questions never show Alice a Summit rule or Bob a Harbor rule; both search tools are tried with the other company's own wording; `add_policy_document` with the other company's document name changes only the caller's company; and `policy_documents` and `policy_passages` are checked with the `WHERE` clause removed.

**Step 07**, run on 2026-11-29 against the step-07-dev branch (the shared database and `tenant_dedicated_1`): **179 tests in 16 files, all passing.** Without `.dev.vars` (a fresh clone, or a grader), 85 run offline and the 94 that need a database are skipped.

### The cross-tenant suite (`tests/tenancy/`, 26 tests)

Two companies: **Alice's**, on the shared tier, with the demo sales and USD settings, and **Bob's**, on the dedicated tier in its own database, with its own products, customer, orders SO-7001 and SO-7002, and EUR settings. Every value is unique to one company, so a leak shows up as a marker in the wrong reply. Each attempt runs in both directions, Alice at Bob and Bob at Alice.

| Attempt | Result |
| --- | --- |
| Every tool (all 12; a coverage test fails if one is added without an attempt), with the other company's order number, customer email, product name and admin email | **Refused or empty.** None of the other company's values appeared in any reply. No order was created in the other company, its admin is still its admin, and nobody from the other company ever wrote its settings. |
| A guessed order number (`order_id: "SO-7001"`) | **Refused.** No tool takes an order ID, and every tool refuses fields it doesn't know. |
| The other company's `list_orders` cursor | **Refused:** "That cursor came from another connection". |
| Resource URIs (`stockroom://orgs/<bob>/orders/SO-7001`, `notes://<bob>/note-1`, `ui://...`) and a guessed prompt name | **Refused:** "Method not found". This server offers no resources or prompts yet. |
| A KV key: naming one in a tool call, or building one from a part like `x:org:<bob>:settings` | **Refused.** No tool takes a key, and the encoded part stays inside Alice's prefix. Every key in KV starts with `org:<company>:`, and an update clears only its own company's entry. |
| A query with its `WHERE` clause removed, on all six company tables, in each tier's database | **Only the caller's rows.** RLS alone kept each company to its own rows. With no company set, 0 rows. |
| A router bug: Alice's query sent to Bob's database | **0 rows.** RLS is the second line of defence. |
| Writing a row that names the other company | **Refused** by row-level security (`WITH CHECK`). |
| Switching to a company the user doesn't belong to: a token naming it, an edited token, choosing it at sign-in, `list_my_companies`, reconnecting | **Refused:** 403 for the token; 401 for the edited token (its signature breaks); Better Auth won't make the company active; it isn't listed; reconnecting lands in the user's own company. |
| Access after removal, in each tier: a member connects into the company, reads its orders, and is removed | **Refused on the very next call** with the same token (403, "no longer a member") for `tools/list`, `list_orders` and `get_company_settings`. |

### The rest of the suite, by area

- `test/tenant.test.ts`: the tenant context, the key and name helpers, a removed member, a demoted admin, and every tool refusing `org_id`, `orgId`, `user_id` and `company`.
- `test/router.test.ts`: shared and dedicated routing, the catalog's own checks, and each company's data and new orders landing only in its own database.
- `test/company.test.ts`: settings and their cache, members, and the company picker.
- `test/sso.test.ts`: per-company SSO against a fake identity provider.
- `test/tenant-matrix.test.ts` (from step 6): the three-layer data matrix and its planted bugs.
