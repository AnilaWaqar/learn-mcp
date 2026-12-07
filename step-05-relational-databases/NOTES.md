# Step 05 notes: relational databases and normal forms with Neon

**Live server:** https://learn-mcp-step-05.anilawaqar101.workers.dev/mcp

The step 04 server, now with a real business database: Neon Postgres. Sign-in stays in D1; sales data goes to Neon.

*(README prompts 1 to 7 are done: built, deployed and tested.)*

## Two databases, two jobs

| Database | Holds | Migrations | Applied with |
| --- | --- | --- | --- |
| **Cloudflare D1** (SQLite) | Sign-in only: users, sessions, companies, members, OAuth clients | `auth-migrations/` | `npm run auth:migrate:local` or `auth:migrate:remote` |
| **Neon** (Postgres) | Business data: the sales schema | `db/migrations/` | `npm run db:migrate` |

## Neon setup

- Project **`learn-mcp`** in AWS Europe Central 1 (Frankfurt), close to where Cloudflare put the D1 database.
- Branches, all set to **never** auto-delete (Neon's default for a new branch is to delete it after one day):

| Branch | Made from | Used by |
| --- | --- | --- |
| `production` | (default) | Nothing; each step gets its own branch |
| `step-05` | `production` | The deployed step 05 Worker (what gets graded) |
| `dev` | `step-05` | `npm run dev`, the tests and `npm run db:migrate` on my machine |

Each later step makes its own branch from the one before, so a step 06 migration can never break step 05 while it's being graded.

- `DATABASE_URL` in `.dev.vars` (gitignored) holds the **dev** branch's pooled connection string. The deployed Worker gets the **step-05** string through `npx wrangler secret put DATABASE_URL`. The string contains the database password, so it never goes in git.

## How the server talks to Neon

**The driver: `@neondatabase/serverless`.** Ordinary Postgres drivers keep a TCP connection open, which a Worker can't do well: each request may run on a different machine and must not keep anything from an earlier one. Neon's driver can send each query as one HTTPS request instead (`neon()`, used by the Worker in `src/db.ts`), or open a WebSocket for a session with transactions (`Pool`, used by the migration runner). Step 06 adds Hyperdrive, Cloudflare's connection pool, for the TCP route.

**The migration runner: `scripts/migrate.ts`** (`npm run db:migrate`). It applies `db/migrations/0001_*.sql`, `0002_*.sql`, ... in order, each exactly once:

- **Each file runs in a transaction**, so it applies completely or not at all.
- **Each applied file is recorded** in `public.schema_migrations` with a SHA-256 checksum, and never runs again.
- **An edited migration stops the runner.** Changing an applied file would leave databases that disagree, so the fix is always a new numbered migration.
- **Two runs can't apply the same file.** Each transaction takes `pg_advisory_xact_lock` and then checks again. A lock held for a whole session wouldn't work here, because Neon's pooled connection string hands each transaction to whichever server connection is free.

I checked all four on the dev branch with throwaway migrations, then removed them: one applied, a second run skipped it, an edit made the runner refuse, and a file that failed halfway (`SELECT 1 / 0`) left neither its table nor a record.

## Tables, rows and keys, using what we've built

**A table** holds one kind of thing, and **a row** is one of those things. The migration runner made the first table on Neon:

```sql
CREATE TABLE public.schema_migrations (
  name       text        PRIMARY KEY,
  checksum   text        NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
```

Each row is one migration that ran: its file name, a fingerprint of its contents and when it ran. Each **column** has a type (`text`, `timestamptz`), and `NOT NULL` means every row must have a value there.

**A primary key** is the column (or columns) that identifies exactly one row, so no two rows can share it. Here it's `name`: the database itself refuses a second row for `0001_flat_sales.sql`. That rule, not our code, is the final guarantee that a migration is recorded once.

**A foreign key** is a column whose value must be the primary key of a row in another table. The sign-in tables from step 04 (in D1) have them:

```sql
CREATE TABLE "member" (
  "id"             text NOT NULL PRIMARY KEY,
  "organizationId" text NOT NULL REFERENCES "organization" ("id") ON DELETE CASCADE,
  "userId"         text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "role"           text NOT NULL,
  ...
);
```

A `member` row says "this user belongs to this company, with this role". Its `organizationId` must name a real company and its `userId` a real user: the database refuses a membership for a company that doesn't exist. `ON DELETE CASCADE` means deleting a company also deletes its memberships, so none are left pointing at nothing.

**How tables relate:**

- **One-to-many:** one company has many members (`member.organizationId` points at `organization.id`).
- **Many-to-many:** a user can belong to many companies, and a company has many users. A many-to-many relationship always needs a table in the middle, and `member` is exactly that: two foreign keys, one to each side. The sales schema will have the same shape: an order has many products, and a product appears in many orders, joined by `order_items`.

## The flat spreadsheet and its anomalies

Migration `0001_staging_flat_sales.sql` loads the "before" picture: a year of sales (2025) the way a small shop might keep it in one sheet, in `staging.flat_sales`. Each row is one order line, and it repeats the customer's name, email and city and the product's name, category and price.

| | |
| --- | --- |
| Rows | 328 order lines |
| Orders | 167 (`SO-1001` to `SO-1167`) |
| Customers | 12 (by email) |
| Products | 14, plus 4 cells that hold several products |

The 160 ordinary orders are generated with arithmetic, not `random()`, so every database that runs the migration gets the same rows (the tests rely on that). Seven rows typed in by hand carry planted problems, each commented in the migration. Price and quantity are `text`, as a spreadsheet import would be, because some cells hold several values.

**What it shows** (`npm run db:query -- db/queries/flat_sales_anomalies.sql`, predict each answer first):

| Anomaly | What the queries show |
| --- | --- |
| **Update anomaly** (already happened) | Sara Malik moved from Lahore to Dubai in August, but her October order `SO-1122` still says **Lahore**, between orders that say **Dubai**: someone copied an old row. Omar Farooq appears as both **Omar** and **Omer**. The **desk lamp** is under both **Lighting** and **Office**. |
| **Update anomaly** (watched live) | Updating only Ayesha's latest row to Islamabad leaves 1 row saying Islamabad and 12 saying Lahore. Which is true? The table can't say. *(rolled back)* |
| **Insert anomaly** | A new product, a standing desk, can't be added until someone orders it: every row is an order line, so the insert fails with `null value in column "order_id"`. The only way in would be a fake order. *(rolled back)* |
| **Delete anomaly** | Deleting Maria's cancelled order `SO-1163` removes the only row for the **laptop sleeve**: its count goes from 1 to 0, and the business forgets the product, its price and its category. *(rolled back)* |
| **First normal form broken** | Four rows cram several products into one cell (`'Notebook A5, Gel pen (10-pack)'`, prices `'4.50, 6.00'`). Even total revenue fails: `invalid input syntax for type numeric: "4.50, 6.00"`. |

All three anomalies have the same cause: **one row holds facts about several things** (an order, a customer and a product), so each fact is copied many times. One customer's city is repeated on 43 rows. Normalizing (prompt 5) gives each fact one home.

One thing that looks like a problem but isn't: the **wireless mouse** sells at 24.99 until June and 22.99 from July. The price really changed, and each sale must keep the price it was sold at. That's the copy we keep on purpose in the normalized design.

## Normalizing, one form at a time

Each step is its own migration, and each keeps its tables in `staging` so you can query any stage. Normalizing forces decisions: a table that holds a fact **once** can't hold two contradicting versions of it, so someone has to choose. Each decision is written as a comment in the migration that makes it.

### First normal form: `0002_first_normal_form.sql`

**The rule:** every cell holds one value, and there are no repeating groups.

**What breaks it:** `product_name`, `unit_price` and `quantity` hold lists in four rows (`'Notebook A5, Gel pen (10-pack)'`, `'4.50, 6.00'`, `'3, 1'`). And `unit_price` and `quantity` are text, not numbers.

**The fix:** `staging.order_lines_1nf`, with one row per product per order and real types (`numeric(10,2)`, `integer`). `unnest()` walks the three lists side by side, so the nth product gets the nth price and quantity: 328 rows become **333**. Neither `order_id` nor `product_name` is unique on its own, but the pair is (no order lists a product twice), so the key is the **composite key** (`order_id`, `product_name`).

### Second normal form: `0003_second_normal_form.sql`

**The rule:** in 1NF, and every non-key column depends on the **whole** key, not part of it.

**What breaks it:**

| Column | Depends on | So |
| --- | --- | --- |
| `order_date`, `customer_name`, `customer_email`, `customer_city` | `order_id` only | partial dependency: move to an orders table |
| `product_category` | `product_name` only | partial dependency: move to a products table |
| `unit_price`, `quantity` | the whole key: this product in this order | stays |

**The fix:** `orders_2nf` (key `order_id`, 167 rows), `products_2nf` (key `product_name`, 14 rows) and `order_lines_2nf` (key `order_id`, `product_name`, with foreign keys to both).

**Decision:** `products_2nf` allows one row per product, so the desk lamp can't be both Lighting and Office. **The most common category wins:** 25 rows say Lighting and 1 says Office, so Lighting.

### Third normal form: `0004_third_normal_form.sql`

**The rule:** in 2NF, and no non-key column depends on **another non-key column**: every fact depends on the key, the whole key, and nothing but the key.

**What breaks it:** in `orders_2nf` (key `order_id`), `customer_name` and `customer_city` depend on `customer_email`, which isn't the key. `order_id → customer_email → customer_city` is a **transitive dependency**: the city is a fact about the customer, not the order. That's exactly why Sara's city was copied onto every order, and why one copy (`SO-1122`) could go stale.

**The fix:** `customers_3nf` (key `customer_email`), and `orders_3nf` keeps only the email as a foreign key.

**Decision:** one row per customer. **The details on the customer's most recent order win**, so Sara lives in **Dubai** and Omar is **Omar Farooq** (39 rows; "Omer" appears once, in March).

**Categories:** `products_2nf` was already in 3NF (the category depends directly on the product). It still gets a `categories_3nf` table, for two reasons 3NF alone doesn't cover: you can add a category before any product uses it (another insert anomaly), and a product can only name a category that exists, so a typo like "Lightning" is refused.

### The design the server uses: `0005_sales_schema.sql`

The 3NF tables, rebuilt in `public` with three changes:

1. **Every row belongs to a company.** `org_id` is the company from step 04's sign-in.
2. **The company is in every key** (book lesson 19.7). Primary keys are (`org_id`, ...), and every foreign key includes `org_id`. An order of company A can only point at a customer of company A, and the database refuses anything else, whatever bug the application has.
3. **Generated integer ids** for categories, products and customers, so renaming a product or fixing an email changes one row and nothing that points at it. Orders keep their business number (`SO-1001`). Names and emails stay `UNIQUE` within a company.

Plus constraints: `NOT NULL` (a fact must be present), `CHECK` (it must make sense: `quantity > 0`, `unit_price >= 0`, an email with `@`, order numbers like `SO-123`) and `UNIQUE` (no duplicates). Indexes cover the foreign keys and `(org_id, order_date)`, which Postgres doesn't add by itself.

**The copy on purpose: `order_items.unit_price`.** It repeats a price that also lives in `products.list_price`, which 3NF would normally forbid. It's deliberate: `list_price` is what the product costs **today**, and `unit_price` is what it cost **on the day of the sale**. The mouse dropped from 24.99 to 22.99 in July, and January's invoices must still say 24.99. So `unit_price` isn't really a copy of the current price: it's a separate fact, the price agreed in that sale. 12 mouse sales kept 24.99 and 14 kept 22.99, while `list_price` is 22.99.

**What happens on delete.** Deleting an order deletes its lines (`ON DELETE CASCADE`), but a product that has ever sold can't be deleted, because an order line points at it. Cancelling `SO-1163` now leaves the laptop sleeve in the catalog.

### The ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "contains"
    products ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        integer category_id PK
        text name UK "unique per company"
    }
    products {
        text org_id PK, FK
        integer product_id PK
        integer category_id FK
        text name UK "unique per company"
        numeric list_price "today's price"
    }
    customers {
        text org_id PK
        integer customer_id PK
        text name
        text email UK "unique per company"
        text city
    }
    orders {
        text org_id PK, FK
        text order_id PK "SO-1001"
        integer customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        text order_id PK, FK
        integer product_id PK, FK
        integer quantity "more than 0"
        numeric unit_price "price at the sale"
    }
```

Every key and foreign key starts with `org_id`. Orders to products is **many-to-many** (an order has many products, a product is in many orders), joined by `order_items`, just like `member` joins users and companies in D1.

### Proof that it worked

`npm run db:query -- db/queries/normalized_checks.sql` (demos are rolled back):

| Check | Result |
| --- | --- |
| Rows at each stage | flat 328 → 1NF 333 lines → 167 orders, 14 products, 12 customers, 5 categories |
| Nothing lost | revenue is **24,889.74** in both the 1NF lines and the final tables (the flat sheet couldn't compute it at all) |
| Update anomaly fixed | moving Sara is one `UPDATE` of one row, and every order sees the new city |
| Insert anomaly fixed | the standing desk can be added before anyone buys it |
| Delete anomaly fixed | deleting `SO-1163` keeps the laptop sleeve |
| Company in every key | an order pointing at another company's customer is refused (foreign key violation) |
| CHECK constraints | a quantity of 0 is refused |

## Your own company's data

The sample data belongs to a demo company, `org_demo`, which no real sign-in can have (Better Auth ids have no underscore). After you sign in to the deployed server, copy it into your own company:

```powershell
npx wrangler d1 execute AUTH_DB --remote --command "SELECT id, name FROM organization"
```

```powershell
npm.cmd run db:seed -- <your company id>
```

`scripts/seed.ts` copies categories, products, customers, orders and order items in one transaction, matching rows by name, email and order number. Running it twice adds nothing. I tested it on `dev` with a throwaway company (5, 14, 12, 167 and 333 rows, then 0 on the second run), then deleted that company. The SQL lives in `src/seed-sql.ts`, so the tests seed their companies the same way.

## The tools

The notes from steps 02 to 04 are gone: their tools, the `note://` resources, the `summarize_notes` prompt, the step 02 bad-tool example, `notes-store.ts` and the `NOTES` KV binding. In their place are three read-only tools over the sales data, plus step 04's admin-only `list_company_members`:

| Tool | The model chooses | What it returns |
| --- | --- | --- |
| `describe_schema` | optionally one table | Each table's purpose, columns (type, required, meaning), primary key, foreign keys, unique and check constraints, and how many rows **your company** has in it |
| `answer_business_question` | one of ten named questions, an optional `year`, a `limit` (1 to 50) for ranked lists | The answer as rows, plus a text summary |
| `compare_designs` | one of five named comparisons | What the flat spreadsheet says, what your normalized tables say, the anomaly behind the difference, and why normalizing avoids it |

The ten questions: `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `sales_by_weekday`, `repeat_customers`, `slow_moving_products` and `recent_orders`. The five comparisons: `customer_cities`, `customer_names`, `product_categories`, `product_catalog` and `total_revenue`.

**Why the model never writes SQL.** A tool that ran SQL from the model would let a single bad answer (or a prompt-injected document) read another company's data or delete a table. So every query is fixed SQL in `src/sales.ts`, written and reviewed in advance. The model only picks from enums: a test checks that no tool input is free text. Values like the year and limit go in as **parameters** through Neon's `sql` tagged template, so a value can never become SQL.

**Why every query is safe for companies.** Every query on sales data filters on `org_id = ${caller.orgId}`, and the company comes from the verified token, never from tool input. The tests sign in two users through the real OAuth flow, give Alice's company the demo data and Bob's nothing, and check that Bob sees no rows from any tool.

**`describe_schema` reads Postgres's own catalog** (`pg_class`, `pg_attribute`, `pg_constraint`), so it always describes the real schema. Migration `0006_schema_comments.sql` adds a `COMMENT` to every table and column, stored with the schema itself, and the tool passes those to the model.

**A few details:**

- Money is Postgres `numeric`, which the driver returns as a string to avoid rounding errors. The queries round to cents and cast to `float8`, so the tools return plain numbers.
- `slow_moving_products` uses a `LEFT JOIN`, so a product that never sold still appears, with 0 units. The year filter sits inside the join, so it narrows the sales, not the list of products.
- An empty answer says why: a year with no sales suggests another year, and a company with no data at all is told to run the seed script.
- A database failure becomes "The database couldn't complete … Try again in a moment". The real error goes only to the Worker's logs.
- The sign-in and consent pages now say "Sales data" instead of "Notes".

## Deploy

The deployed Worker is `learn-mcp-step-05`, with its own D1 database for sign-in (`learn-mcp-step-05-auth`, so step 04's users stay separate) and the Neon **`step-05`** branch for sales data. I keep that branch's connection string in `.dev.vars.step-05` (gitignored, like `.dev.vars`), so the migrations can run on it without touching `dev`. From `step-05-relational-databases/`:

```powershell
npx wrangler d1 create learn-mcp-step-05-auth
```

(Paste the `database_id` it prints into `wrangler.jsonc`.)

```powershell
npm.cmd run auth:migrate:remote
```

```powershell
node --env-file=.dev.vars.step-05 scripts/migrate.ts
```

```powershell
npx wrangler secret put DATABASE_URL
```

(Paste the `step-05` branch's pooled connection string.)

```powershell
npx wrangler secret put BETTER_AUTH_SECRET
```

```powershell
npm.cmd run deploy
```

The migrations ran cleanly on the fresh `step-05` branch (all six applied), and it holds the same data as `dev`: 167 orders and revenue of 24,889.74.

**Set the secrets before the first deploy.** I deployed first, and for a few seconds the new Worker ran without `BETTER_AUTH_SECRET`. Step 04's check refused to run without it, so `/mcp` answered 500 until the secret reached every Cloudflare location. That's the check doing its job (failing closed), but setting the secrets first avoids the gap. On a brand-new Worker, `wrangler secret put` asks to create it first.

After you sign in from Claude or ChatGPT, your company has no sales data yet. Load the sample data into it, against the `step-05` branch:

```powershell
npx wrangler d1 execute AUTH_DB --remote --command "SELECT id, name FROM organization"
```

```powershell
node --env-file=.dev.vars.step-05 scripts/seed.ts <your company id>
```

### Testing in Claude and ChatGPT

I connected the deployed server in both apps with one new account (step 05 has its own sign-in database, so my step 04 account doesn't exist here), seeded my company with the sample data on `step-05`, and tried the README's prompts: explain the schema, three business questions, and why the old spreadsheet put a customer in two cities. Both apps answered from the tools.

| App | `clientId` | Method |
| --- | --- | --- |
| Claude | `https://claude.ai/oauth/mcp-oauth-client-metadata` | CIMD |
| ChatGPT | `https://chatgpt.com/oauth/client.json` | CIMD |

Both signed in to the same user and company, so they see the same data: 167 orders and revenue of 24,889.74.

My first try in Claude stopped after discovery: the logs (`npx wrangler tail`) showed Claude reading both discovery documents, but never opening `/api/auth/oauth2/authorize`, so the sign-in window never opened. Removing and re-adding the connector worked. On the next try, "Sign in" said "User not found" because I used my step 04 account; "Create an account" fixed that.

## Things I learned

- **Check the data before trusting your story about it.** I meant Sara's two cities to be a stale copy, but the arithmetic made every later order say Dubai, so the "contradiction" was just her real history. Querying her rows before normalizing caught it, and I fixed migration 0001 to plant the stale `SO-1122` row. That was only allowed because 0001 had run on nothing but my `dev` branch: I reset it there and re-applied. Once a migration is shared, the fix is always a new migration.
- **The driver shifts dates.** By default it turns a `date` into a JavaScript time at local midnight, which printed `2025-12-23` as `2025-12-22T19:00:00.000Z` here (UTC+5). The query runner now prints dates as Postgres stores them.

## Run and test

```powershell
npm.cmd run db:migrate
```

```powershell
npm.cmd test
```

```powershell
npm.cmd run typecheck
```

```powershell
npm.cmd run db:query -- db/queries/flat_sales_anomalies.sql
```

```powershell
npm.cmd run db:query -- db/queries/normalized_checks.sql
```

`npm.cmd test` runs 57 tests. The ones in `test/db.test.ts`, `test/flat-sales.test.ts`, `test/sales-schema.test.ts` and `test/sales-tools.test.ts` query Neon from inside the Workers runtime (using `DATABASE_URL` from `.dev.vars`), and are skipped when it isn't set, so the rest still run offline. The flat-sales tests also prove the anomaly demos rolled their changes back. `sales-tools.test.ts` deletes its test companies when it finishes, so `dev` keeps only `org_demo`.

| Test file | Checks |
| --- | --- |
| `tools.test.ts` | The four tools the model sees, all read-only with output schemas; no free-text input; bad input refused with a hint; a database failure hidden behind a safe message |
| `sales-tools.test.ts` | Every question and comparison on real data (monthly revenue adds up to 24,889.74); an empty year; **tenant isolation**: Bob sees none of Alice's data |
| `roles.test.ts` | Step 04's role checks: admin-only tool, demotion and removal counted on the very next request |
| `oauth.test.ts`, `security.test.ts`, `factory.test.ts` | Step 04's sign-in, security review and per-request server, unchanged |
| `db.test.ts`, `flat-sales.test.ts`, `sales-schema.test.ts` | The connection, the spreadsheet's anomalies and the normalized schema |

### Screenshots retaken (2026-12-03)

The first `claude.png` and `chatgpt.png` were blank images, so I retook both with the same prompt: "explain my sales database schema in plain words, then tell me which customer has spent the most in total".

- `claude.png`: Claude ("Used sales data step 5") explains the 5 tables, `org_id` and `unit_price`, and names the top spender, Hina Raza (Karachi), 3,635.30 over 15 orders.
- `chatgpt.png`: ChatGPT ("@learn-mcp-step-05", "Explained schema and computed top customers by spending") gives the same 5 tables and the same top 10, with Hina Raza first at 3,635.30.
- ChatGPT now signs in with a second step 05 account (a "+chatgpt" alias of my email), because I no longer had the first account's password. Its company was seeded with `scripts/seed.ts` on the `step-05` branch (5 categories, 14 products, 12 customers, 167 orders, 333 order items), so both apps show the same numbers from two different companies.
- The full-size captures are in `screenshots/`.

## Fixed later (2026-12-05): the nodejs_compat flag

- **What was wrong:** this step's `wrangler.jsonc` had `"compatibility_flags": ["nodejs_compat"]`. That isn't needed: from 2026-08-04 on, Node.js compatibility is on by default, and this step's `compatibility_date` is 2026-11-01. The bootcamp's stack rule says to add no `nodejs_compat` flag.
- **What changed:** I removed the flag, regenerated `worker-configuration.d.ts` with `wrangler types`, and ran the typecheck and the tests again: all pass. (Steps 2 and 5 each had one run where the first test timed out at 5 s while the runtime started; a second run passed in full.) Then I redeployed the Worker from the first Cloudflare account (`anilawaqar101`), where this step lives: version `0e7e59a6`, and the live `/mcp` answered `tools/list` again (steps 1 to 3 list their tools; steps 4 and 5 answer 401 without a token, as they should).
- **The tag:** `step-05-done` still points to the original submission. This fix is in a later commit on `main`. I didn't move the tag, so the history stays as it was graded.
