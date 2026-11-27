# Step 06 notes: production data tools on Neon

The step 05 sales server, made ready for real clients: Hyperdrive in front of Neon, a least-privilege database role, paged and transactional tools, and row-level security.

*(This file grows as the step is built. Done so far: README prompts 1 to 5.)*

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

## Run and test

```powershell
npm.cmd test
```

```powershell
npm.cmd run typecheck
```

`npm.cmd test` runs 82 tests, all passing three times in a row. The database tests use `.dev.vars` and are skipped without it. The tool tests seed their own test companies and delete them afterwards, so `step-06-dev` keeps only the demo company and mine.
