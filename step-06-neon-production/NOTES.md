# Step 06 notes: production data tools on Neon

**Live server:** https://learn-mcp-step-06.anilawaqar101.workers.dev/mcp

The step 05 sales server, made ready for real clients: Hyperdrive in front of Neon, a least-privilege database role, paged and transactional tools, and row-level security.

*(README prompts 1 to 7 are done: built, deployed and tested.)*

## Branches

| Neon branch | Made from | Used by |
| --- | --- | --- |
| `step-05` | `production` | The step 05 server (left alone while it's graded) |
| `step-06` | `step-05` | **Production** for step 06: the deployed Worker, through Hyperdrive |
| `step-06-dev` | `step-06` | **Development**: `wrangler dev`, the tests and my experiments |

Both step 06 branches are set to never auto-delete (Neon's default deletes a new branch after a day). A child branch copies its parent's roles and passwords, so `step-06-dev`'s owner string is `step-06`'s with a different host.

Secrets live in two gitignored files: `.dev.vars` (`step-06-dev`) and `.dev.vars.step-06` (`step-06`). Each has the **owner's** direct connection string and the **`stockroom_app` password** for that branch; `.dev.vars` also has the local Hyperdrive string.

## Why Hyperdrive (what pooling changes)

A Worker can't keep a database connection open between requests. Without a pool, every tool call would open a new connection to Neon: TCP, then TLS, then a Postgres login, several round trips before the first query runs. Many busy Workers doing that also eat into the database's connection limit.

Hyperdrive is a pool that Cloudflare runs close to the Worker. It keeps warm connections to Neon, and each request borrows one in a few milliseconds. So:

- The Worker creates a cheap client per request (`src/db.ts`) and never manages connections itself.
- Hyperdrive connects to Neon's **direct** host (not the `-pooler` one): it does the pooling itself, so a second pool in Neon would only add a hop.
- The Neon connection string, password included, lives **inside Hyperdrive**. The Worker has no `DATABASE_URL` secret any more, only the `HYPERDRIVE` binding.

**The driver changed** from Neon's serverless driver to **postgres.js**, one of the two Hyperdrive supports (with `pg`). I chose it over `pg` because it writes SQL as a tagged template, `` sql`... ${value}` ``, like the Neon driver did, so every query in `sales.ts` stayed the same. Each `${value}` is still sent as a parameter. One surprise: postgres.js 4 removed `sql.array()`; arrays are now passed as they are.

### Query caching is OFF

By default Hyperdrive caches read queries for 60 seconds, matched by their SQL text and parameters. Once row-level security arrives, the **same** query (`SELECT … FROM orders`) returns different rows depending on which company is set for the transaction, and the cache can't see that setting. With caching on, company B could be handed company A's cached orders. So the config is created with `--caching-disabled`, and `wrangler hyperdrive get` confirms `"caching": { "disabled": true }`.

## Two roles: least privilege

Neon gives every project an owner role, `neondb_owner`. I checked it on `step-06`:

```text
neondb_owner: rolsuper false, rolbypassrls TRUE, member of neon_superuser
```

**It bypasses row-level security.** If the Worker kept connecting as the owner, the policies coming in prompt 6 would never apply to it. So there are now two roles:

| Role | Used for | Can |
| --- | --- | --- |
| `neondb_owner` | Migrations, the seed script, test setup | Everything (and skips RLS) |
| `stockroom_app` | **The Worker, through Hyperdrive** | Read the five business tables and the demo spreadsheet; add orders and order lines. Nothing else |

`stockroom_app` is created by migration `0007_app_role.sql`, **with SQL on purpose**: roles made in Neon's console join `neon_superuser` and get `BYPASSRLS`; roles made with SQL don't. The migration creates it without a password (`NOLOGIN`), so no secret is ever in a migration or in git. `npm run db:app-role` then gives it `LOGIN` and the password from `.dev.vars`, and logs in as it to prove the password works and that it isn't a superuser and can't bypass RLS.

What `stockroom_app` can and can't do, checked on `step-06-dev`:

| It tries to… | Result |
| --- | --- |
| Read orders, read the spreadsheet | allowed |
| Change a price, delete an order, add a customer | permission denied |
| Create or drop a table | refused |
| Read `schema_migrations` or the other staging tables | permission denied |

It can still read **every company's** orders. Row-level security (prompt 6) fixes that; until then the tools' `WHERE org_id = …` does the filtering.

## Setup commands

From `step-06-neon-production/`. For development (`step-06-dev`):

```powershell
npm.cmd run db:migrate
```

```powershell
npm.cmd run db:app-role
```

For production (`step-06`):

```powershell
node --env-file=.dev.vars.step-06 scripts/migrate.ts
```

```powershell
node --env-file=.dev.vars.step-06 scripts/app-role.ts
```

Then Hyperdrive, once, connecting as `stockroom_app` to `step-06`'s **direct** host, with caching off:

```powershell
npx wrangler hyperdrive create learn-mcp-step-06 --caching-disabled --connection-string="postgresql://stockroom_app:<password>@<step-06 direct host>/neondb?sslmode=require"
```

Paste the `id` it prints into `wrangler.jsonc` (the id isn't a secret).

## Local development and tests

- **The Worker** reaches Neon only through `env.HYPERDRIVE.connectionString`. Locally there's no real Hyperdrive: `wrangler dev` uses `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, and the tests pass the same string to the test runtime (`hyperdrives` in `vitest.config.ts`). It points at `step-06-dev` **as `stockroom_app`**, so locally the Worker has exactly the rights it has in production.
- **Test setup** that the Worker's role isn't allowed to do (seeding a test company, reading the staging tables) uses a separate owner connection (`test/owner.ts`), which only the tests get.
- `test/db.test.ts` checks the Worker logs in as `stockroom_app`, isn't a superuser, can't bypass RLS, and can't change the schema, update, delete, add customers or read `schema_migrations`.

## List and summary tools

Two new read-only tools, so the model can work with thousands of orders without filling its context.

### `list_orders`: one page at a time

| Input | Meaning |
| --- | --- |
| `from`, `to` | Dates as `YYYY-MM-DD`, both ends included. `from` after `to` is refused. |
| `customer_email` | One customer's orders (case doesn't matter). Must be an email. |
| `product` | Orders that include this product, by its exact name (case doesn't matter). At most 120 characters. |
| `limit` | Orders per page, 1 to 50 (default 20). |
| `cursor` | The `nextCursor` from the previous page. |

Each order comes back with its number, date, customer, number of lines and total, newest first.

**Why a cursor and not "skip the first 50".** The usual way to page is `LIMIT 50 OFFSET 100`. It has two problems for a live system. If a new order arrives between page 1 and page 2, everything shifts by one, and the model sees an order twice (or misses one). And `OFFSET 10000` makes Postgres walk past 10,000 rows to throw them away. Instead, the cursor remembers **where the last page stopped**: the date and number of its last order. The next page asks for "orders that come after this one", `(order_date, order_id) < (last date, last number)`, which an index answers directly and which new orders can't disturb.

The cursor the model sees is opaque (base64url of a small JSON object). A cursor that isn't one we made gets a clear "start again without a cursor" error, never a database error.

The query asks for **one more row than the page size**. If it comes back, there's a next page; the extra row is dropped.

### `get_sales_summary`: totals instead of rows

`group_by` is `month`, `product` or `customer`, with an optional `from`/`to`. Each row has orders, units sold and revenue; months come oldest first, products and customers ranked by revenue (top `limit`). It also returns the **totals** for the whole range, so the model can say "out of 24,889.74".

**Reused, not copied.** The README asks to reuse the queries behind `answer_business_question` where they fit. Three of its questions were exactly a summary grouped by month, product or customer, so `monthly_revenue`, `top_products` and `best_customers` now call `salesSummary` with the year turned into a date range. The SQL lives in one place. Their answers gained a column or two (units sold, the customer's email), nothing was lost.

### Input rule, updated

In step 05 a test checked that **every** text input was a fixed list. A customer's email or a product's name can't be a fixed list, so the rule is now: every text input is a fixed list, **or** has a format, a pattern or a length limit (`email`, `YYYY-MM-DD`, at most 120 characters). Either way the value is a **parameter**, never part of the SQL text.

### Tests

- Paging through Alice's company 50 at a time takes exactly **4 pages** (50 + 50 + 50 + 17), sees all **167** orders **once each**, newest first, and the totals add up to **24,889.74**.
- Filters: by customer email (in any case), by product (only `SO-1163` has the laptop sleeve), by a March date range.
- The summary by month, by product and by customer each adds up to **24,889.74**, with totals of 167 orders.
- Bad input is refused with a hint: an impossible date, `from` after `to`, a non-email, `limit` 51, a made-up cursor, an unknown `group_by`.
- **Tenant isolation:** Bob gets no orders and no sales from either tool.

## `create_order`: the first tool that writes

**Input:** an existing customer's email and 1 to 20 lines, each a product name and a quantity (1 to 1,000). A product may appear only once (the model is told to add up its quantities). The date is today, set by the server, not chosen by the model.

**Inside ONE transaction** (`sql.begin`), in this order:

1. Find the customer **in this company**. None: "No customer with the email …", and nothing is written.
2. Find every product **in this company**, with today's price. Any unknown names are listed in the error, and nothing is written.
3. Take a lock for this company (`pg_advisory_xact_lock`, released at `COMMIT`), then pick the next number, `SO-` + (highest + 1). Without the lock, two orders created at the same moment could both read "highest is 1167" and both try `SO-1168`. The lock is per company, so other companies never wait.
4. Insert the order, then each line. Each line's `unit_price` is read from `products.list_price` inside the `INSERT`: **the copy on purpose** from step 05, so a later price change never rewrites this sale.

If anything fails at any point, Postgres rolls back the whole transaction: there is never an order without its lines.

**Annotations:** not read-only (it writes), not destructive (it only adds, never changes or removes), **not idempotent** (calling it twice makes two orders). The description tells the model to call it once per order and to check `list_orders` instead of retrying when unsure.

**Errors:** a problem with the request (unknown customer or product, bad input) gets a message that says how to fix it. A database failure gets "couldn't create the order right now, and nothing was saved"; the real error goes only to the logs.

**Privileges:** `stockroom_app` already had exactly what this needs from prompt 3: `INSERT` on `orders` and `order_items` (and `SELECT`, which `RETURNING` uses). It still can't change prices, customers or past orders.

### Tests

- **It works:** an order for Sara (desk lamp × 2, USB-C cable × 3) gets `SO-1168`, each line carries today's list price (32 and 8.99), the total is 90.97, it shows up first in `list_orders`, and the company's revenue grows by exactly 90.97.
- **Bad requests write nothing:** an unknown customer, or one unknown product among good ones, is refused and the order count doesn't change.
- **All or nothing:** a test-only database trigger makes the *second* line fail after the order row is already inserted. The tool reports "nothing was saved", the trigger's message doesn't leak, and the order count is unchanged: the order was rolled back with its line. The trigger is dropped afterwards.
- **Numbers don't collide:** five orders created at the same moment get five different numbers.
- **Tenant isolation:** Bob can't create an order for Alice's customer; to him she doesn't exist.
- Bad input is refused with a hint: no lines, 21 lines, quantity 0, a non-email, the same product twice.

## Row-level security

Until now, keeping companies apart depended on every query remembering `WHERE org_id = …`. One forgotten filter and one company sees another's orders. Row-level security (RLS) makes **Postgres itself** add that filter to every query, as a second guard behind the code.

### The policies (`0008_row_level_security.sql`)

On all five business tables:

```sql
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.orders
  FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
```

- **`USING`** decides which rows a query may **see** (and so read, or try to change).
- **`WITH CHECK`** decides which rows a query may **write**.
- **`ENABLE`** turns RLS on; **`FORCE`** applies it even to a table's owner, so no role that owns a table skips it by accident. (`neondb_owner` still skips it through `BYPASSRLS`; it's for migrations only, and the Worker never uses it.)
- **It fails closed.** With no company set, `current_setting('app.tenant_id', true)` is empty, `org_id = ''` is never true, and the query sees nothing and can write nothing.
- The GRANTs from `0007` still decide **what** the role may do (read, add orders); the policy decides **whose** rows.
- `staging.flat_sales` has no RLS: it's the shared demo spreadsheet, with no `org_id` and no company's data.

### `forTenant`: one place that sets the company (`src/tenant.ts`)

```ts
forTenant(sql, caller.orgId, (tx) => listOrders(tx, ...))
```

opens a transaction, runs `SELECT set_config('app.tenant_id', $1, true)` with the company from the **verified token** (as a parameter, never pasted into SQL), runs the tool's queries, and commits, or rolls everything back if they throw. The `true` means **for this transaction only**: Hyperdrive hands connections from one request to the next, and a session-wide setting could follow a connection into another company's request. A test proves it: after the transaction, the same connection has no company and sees no orders.

**Every tool uses it**, and the type checker enforces that: every query in `src/sales.ts` takes a `Tx` (a transaction), not a plain connection, so a query can't even be called outside a transaction. `create_order` no longer opens its own transaction; it runs inside the tool's `forTenant` one.

The tools also **keep their own `WHERE org_id = …`**. That's defense in depth: two independent guards, so one bug in either still leaks nothing.

One consequence: inside a transaction, a statement that fails **aborts everything after it**. `compare_designs` deliberately runs a query that fails (summing the spreadsheet's `'4.50, 6.00'` cells), so that query now runs in a **savepoint**: a mark inside the transaction that only it is rolled back to.

### What RLS doesn't cover (book lesson 19.10)

| Gap | How it's closed |
| --- | --- |
| **The company in every key** | Since step 05: every primary and foreign key starts with `org_id`. |
| **"Not found" giving away that a row exists** | `create_order` answers exactly the same for another company's customer as for an email that doesn't exist (tested). The RLS-hidden row and the missing row look identical. |
| **Roles that skip RLS** | The Worker connects only as `stockroom_app` (`NOBYPASSRLS`, tested). |
| **`SECURITY DEFINER` functions** (they run as their owner, who bypasses RLS) | None exist in `public` or `staging`; a test keeps it that way. |
| **Caches** | Hyperdrive query caching is off (prompt 3). |
| **Rows in logs and errors** | A postgres.js error carries the query's **parameters** and the failing **row** (`Key (org_id, email)=(…, sara@…)`). `safeErrorFields` logs only the error code, table and constraint. The model only ever sees a generic message. Tested. |

### The data matrix (book lesson 19.12): `test/tenant-matrix.test.ts`

Two companies with **different** data, so a leak shows: Alice gets the demo sales, Bob a small set of his own (Bob Widget, Bob Category, `bob.customer@bob.example`). Three layers:

| Layer | Acts as | Checks |
| --- | --- | --- |
| **1. Tables** | `stockroom_app` through Hyperdrive, with RLS | Each company sees all of its own rows in each of the 5 tables and none of the other's; with no company set, nothing at all; writing a row into the other company is refused; the setting doesn't outlive its transaction. |
| **2. Tools** | Signed-in users, through `/mcp` | Each company calls **every** tool (all 10 questions, all 5 comparisons, paging, filters, every grouping, `create_order` with the other's customer, the member list): about 60 calls. No reply contains anything of the other company's. Each still sees its own data. A test fails if the server lists a tool the matrix doesn't cover. |
| **3. The code's own filters** | The owner, who **bypasses** RLS | Every query function still returns only the caller's company. If RLS were ever off, the code alone would hold. |

Writing it, the matrix flagged three "leaks" that weren't: `create_order` repeating the email **the caller typed** in its error, and `describe_schema` showing `SO-1001`, which is only the example in a column comment. I fixed the matrix (ignore what the caller sent in; use a marker that's only in the data), not the server.

### The planted bugs

Each is added on purpose inside a test, must be caught, and is removed again:

| Bug | Caught by | Result |
| --- | --- | --- |
| **1. A query with no `WHERE` clause** (a "top customers" that forgot `org_id`) | Layer 3 | Bob's customer shows up in Alice's answer: caught. Through RLS the same buggy query still hides Bob's rows, which is exactly why there are two guards. |
| **2. A policy whose `WITH CHECK` allows anything** | Layer 1, writes | Alice can write an order into Bob's company: caught. The policy is restored and the matrix passes again. |
| **3. A query run outside `forTenant`** | Layer 1, reads | RLS fails closed, so nothing leaks, but each company's own data is missing: reported as "Alice can't see their own orders". |

**Why bug 2 isn't "a policy without `WITH CHECK`"**, as the README phrases it: in Postgres, a `FOR ALL` policy with no `WITH CHECK` **reuses its `USING` expression** for writes, so leaving it out doesn't open a hole. The real-world mistake is a check that allows everything, `WITH CHECK (true)`, so that's the one planted.

## Deploy and test

The live server is `https://learn-mcp-step-06.anilawaqar101.workers.dev/mcp`. From `step-06-neon-production/`:

```powershell
node --env-file=.dev.vars.step-06 scripts/migrate.ts
```

(This applied `0008`, row-level security, to the `step-06` production branch; `0007` and the role password were already there from prompt 3.)

```powershell
npx wrangler d1 create learn-mcp-step-06-auth
```

```powershell
npm.cmd run auth:migrate:remote
```

```powershell
npx wrangler deploy --secrets-file <a JSON file with BETTER_AUTH_SECRET>
```

**The secret went up with the deploy this time.** In step 05 I deployed first and set the secret afterwards, and for a few seconds the new Worker ran without it and answered 500. `wrangler deploy --secrets-file` uploads the secret as part of the same version, so there was no gap: the first five checks after the deploy were all correct (401 with the sign-in pointer, both discovery documents 200). The temporary secrets file lived outside the repo and was deleted straight after.

The deploy lists three bindings: `AUTH_DB` (D1), `HYPERDRIVE` (the config with caching off) and `BETTER_AUTH_SECRET` (stored as `secret_text`). There's no `DATABASE_URL` any more: Hyperdrive holds the connection string.

### Connecting

Step 06 has its own sign-in database, so it needs a new account. My first try didn't reach the server at all: the logs (`npx wrangler tail`) showed no requests, because the connector I was using still pointed at an earlier step. Adding a connector with the step 06 URL fixed it; Claude detected "Sign in now" and CIMD, and after sign-up and consent it called `/mcp` straight away. Then I loaded the sample data into my new company on `step-06`:

```powershell
node --env-file=.dev.vars.step-06 scripts/seed.ts <my company id>
```

### How to confirm the requests go through Hyperdrive

Ask Neon who is connected to the `step-06` branch, as the owner:

```sql
SELECT usename AS role, count(*) AS connections
FROM pg_stat_activity
WHERE datname = current_database()
GROUP BY usename;
```

After trying the tools in Claude, it showed **5 connections as `stockroom_app`**. Only Hyperdrive logs in as that role on `step-06` (its password is inside the Hyperdrive config), and the Worker has no other way to reach Neon. Those 5 are Hyperdrive's pool: connections it keeps open and lends to each request. Before any tool had run, there were none: listing the tools doesn't touch the database. The Cloudflare dashboard (Hyperdrive → `learn-mcp-step-06`) also shows the queries and connections.

### What I tried in Claude

| Prompt | Result |
| --- | --- |
| Recent orders, then the next page | `list_orders` paged with its cursor |
| Sara's orders from 2025; orders with the laptop sleeve | the filters |
| Summary by month with the year's total; top products; top customers | `get_sales_summary` |
| "Create an order for sara.malik@example.com: 2 Desk lamps and 1 Monitor arm" | **`SO-1168`**, 2 lines, total **123.00** (2 × 32 + 1 × 59, today's list prices), checked in Neon |
| "Create an order … 1 Flux capacitor" | refused: not a product, **nothing recorded**; Claude offered real product names instead |

### ChatGPT

I added the same URL in ChatGPT's developer mode (authentication: OAuth) and signed in with the **same account**, so it landed in the same company with the same data. Like Claude, it registered through **CIMD**:

| App | `clientId` |
| --- | --- |
| Claude | `https://claude.ai/oauth/mcp-oauth-client-metadata` |
| ChatGPT | `https://chatgpt.com/oauth/client.json` |

My first try didn't reach the server: ChatGPT was still using an earlier step's connector. With a connector for the step 06 URL it worked, and "Create an order for chen.wei@example.com: 3 Notebook A5 and 1 Stapler" created **`SO-1169`**: 3 × 4.50 + 1 × 9.50 = **23.00**, the next number after Claude's `SO-1168`, checked in Neon.

### What the test run taught me: the model may see only the text

Every answer was right, but reading Claude's replies closely showed three things it said it **couldn't** see:

| Claude said | Why |
| --- | --- |
| "The previous result didn't include the cursor value, so I'll get the next page by date" | `list_orders` put `nextCursor` only in `structuredContent`; its text said "call again with nextCursor" without the value. Claude's date-based workaround happened to give a correct page, but it skipped the cursor's protection against orders arriving between pages. |
| "The schema description didn't list any unique or check constraints … nothing stops two customers from having the same email" | **Wrong**: `UNIQUE (org_id, email)` exists. `describe_schema` sent the constraints only in `structuredContent`. |
| "The tool didn't return a join date" | `list_company_members` had `joinedAt` only in `structuredContent`. |

So Claude relied on each tool's **text** content. The lesson: **anything the model needs must be in the text**, not only in the structured data, which may be meant for the app rather than shown to the model. The fix:

- `list_orders`' text now ends with the cursor's value: `… call list_orders again with the same filters and cursor: "eyJ…"`.
- `describe_schema`'s text lists every column with its type and `NOT NULL`, and every primary key, foreign key, `UNIQUE` and `CHECK`.
- `list_company_members`' text includes each member's join date.

New tests read **only the text**, as Claude did: following the cursor from the text pages through all 167 orders in 4 pages; the schema text contains `UNIQUE (org_id, email)` and `CHECK ((quantity > 0))`; the member list's text has a join date.

## Run and test

```powershell
npm.cmd test
```

```powershell
npm.cmd run typecheck
```

`npm.cmd test` runs 98 tests (including the data matrix), all passing on repeated runs. The database tests use `.dev.vars` and are skipped without it: on a fresh clone with no `.dev.vars`, 44 run and pass and 54 are skipped. The tool tests seed their own test companies and delete them afterwards, so `step-06-dev` keeps only the demo company and mine.

**A fix found later, while starting step 07:** at first, without `.dev.vars` the tests didn't skip, they **didn't start at all**. The test plugin reads the `HYPERDRIVE` binding from `wrangler.jsonc` and refuses to start unless `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` is set, and it checks that before the `hyperdrives` option in `vitest.config.ts` (which supplies a harmless placeholder) is applied. I never noticed, because my machine always had `.dev.vars`; a grader cloning the fork would have. `vitest.config.ts` now sets the placeholder itself when the variable is missing. I checked both ways: with `.dev.vars` moved aside, 44 pass and 54 skip; with it, all 98 pass.

### Screenshots retaken (2026-12-03)

The first `claude.png` and `chatgpt.png` were blank images, so I retook both.

- `claude.png`: Claude ("Used learn-mcp-step-06") shows my 5 most recent orders, then the next 5 with `nextCursor`, and creates **SO-1168** for sara.malik@example.com (2 Desk lamps and 1 Monitor arm, 2 × 32 + 1 × 59 = **123**).
- `chatgpt.png`: ChatGPT ("@learn-mcp-step-06") pages through the same orders (SO-1168 now on top), asks "Allow ChatGPT to use learn-mcp-step-06?" before the write, and after "Allow once" creates **SO-1169** for chen.wei@example.com (3 Notebook A5 and 1 Stapler, 3 × 4.50 + 1 × 9.50 = **23.00**).
- Both apps now sign in with a new step 06 account (a "+step06" alias of my email), because I no longer had the first account's password. Its company was seeded with `scripts/seed.ts` on the `step-06` branch (167 orders), and I checked that it is the branch behind the `learn-mcp-step-06` Hyperdrive config (`ep-royal-tooth`). After the tests it holds 169 orders, ending SO-1169.
- The full-size captures are in `screenshots/`.
