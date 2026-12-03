# Step 11 notes: Per-User State with Durable Objects

**Live server:** https://learn-mcp-step-11.anilawaqar-mcp.workers.dev/mcp (deployed 2026-12-03, prompt 7; second Cloudflare account, see prompt 1)

The step 10 multi-tenant sales server (widgets and skills included), now adding a `UserState` Durable Object per signed-in user: a draft order built over several calls and an exact per-user rate limit.

## Prompt 1: the copy and the Neon branches (done, 2026-12-03)

### The copy (done)

- Copied step 10's source and config into `step-11-durable-objects/`: `src/`, `widgets/`, `scripts/`, `test/`, `tests/`, `db/`, `policies/`, `auth-migrations/`, `evals/`, `TENANCY.md`, `.dev.vars.example`, `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc` and `worker-configuration.d.ts`.
- **Not copied:** the bootcamp's `README.md` (this folder's own is unchanged), `NOTES.md`, `node_modules/`, `.wrangler/`, `dist/`, step 10's `.dev.vars` and `.dev.vars.step-10`, and step 10's screenshots (`screenshots/`, `claude.png`, `chatgpt.png`).
- Renamed the Worker to **`learn-mcp-step-11`** (`wrangler.jsonc`), and the package (name and description), the MCP server's name (`src/server.ts`), the `server:` line in both skills' frontmatter and in the generated playbook skill (`src/playbook.ts`), the D1, Hyperdrive and KV names in the setup comments, the origin example in `src/auth.ts`, and the comments and scripts that name this step's branches or env files (`step-11-dev`, `step-11`, `.dev.vars.step-11`). Comments that say a feature came **from** step 10 ("The playbook (step 10)") were left as they are.
- Step 10's resource ids in `wrangler.jsonc` were replaced, so step 11 never uses step 10's auth database, connections or cache.

### compatibility_date: 2026-11-30, checked again

AGENTS.md says to use the day the step is created (2026-12-03, UTC). The pinned Wrangler is still 4.168.0 (workerd 1.20261123.1). A throwaway Worker run with `wrangler dev` on 2026-12-03:

| Date | Result |
| --- | --- |
| 2026-12-03 | Refused: "newest date supported by this server binary is 2026-11-30" |
| 2026-12-01 | Refused, same message |
| 2026-11-30 | Runs (`GET /` 200) |

So `compatibility_date` stays **2026-11-30**, with the reason in a comment in `wrangler.jsonc`, as in step 10.

### npm install and typecheck

- `npm install`: done. The same **4 high-severity advisories** as step 10 (`ws` 8.21.0, pinned exactly by `miniflare`, reaching `wrangler` and `@cloudflare/vitest-plugin`). Same decision as step 10: left as they are, because the pins are the tested toolchain and `ws` runs only locally, never in the deployed Worker. Revisit in step 16.
- `npm run typecheck`: **passes**.

### Neon: two new branches in `learn-mcp-2`, as in step 10

| Branch | From | Endpoint | Used by |
| --- | --- | --- | --- |
| `step-11` (`br-restless-credit-bh2nfrmi`) | `step-10` | `ep-green-dew-bh99jham` | **Production** (`.dev.vars.step-11`) |
| `step-11-dev` (`br-royal-dew-bht1j5e6`) | `step-10-dev` | `ep-mute-brook-bhvf1yaw` | **Development** and the tests (`.dev.vars`) |

- Made by hand in the Neon Console, both with **Expires: Never**. The first was created as `Step-11` and renamed to `step-11` to match the `step-NN` pattern. The project now has 5 of its 10 branches.
- Each branch's endpoint was checked in the console against the host in its env file: they match.
- The owner strings were pasted by hand. `&channel_binding=require` was removed from both (the driver in workerd can't do channel binding; step 10, prompt 1). TLS is still required (`sslmode=require`).
- New random `APP_ROLE_PASSWORD`s (one per branch) and a local `BETTER_AUTH_SECRET` were generated and never printed. The `tenant_dedicated_1` and `stockroom_app` strings were built from the owner strings.
- **Both branches:** `migrate.ts --all` → 0 applied, **12 already applied** in `neondb` and `tenant_dedicated_1` (inherited from the parents). `app-role.ts` → `stockroom_app`, superuser false, bypasses row-level security false.
- The branches carry step 10's rows, but those belong to step 10's companies (step 10's D1). Step 11's companies sign up afresh and get their demo data from `scripts/seed.ts` at prompt 7.

### Cloudflare resources

- **D1** `learn-mcp-step-11-auth` (`3530bc2c-7736-428c-877f-5f1493b24988`): all 4 auth migrations applied remotely (tables include `organization`, `member`, `tenants`, `ssoProvider`, `jwks`). 8 of the free plan's 10.
- **KV** `learn-mcp-step-11-cache` (`087fcc1ba6704d7a952fe9411bc16380`).
- **Hyperdrive** `learn-mcp-step-11` (`4f4bbd2372754758b1a925cad5ec2a3d`): `stockroom_app` on `step-11`'s direct host, `neondb`, caching disabled.
- **Hyperdrive** `learn-mcp-step-11-dedicated-1`: **not created.** Cloudflare refused it: "This account has reached its limit for how many Hyperdrives it can have (10)" (code 2019). Steps 06 to 10 already use 9, plus step 11's first. The Workers Free plan allows 10 configs per account, Workers Paid 100 ([Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/)).

### Decision (2026-12-03): a second free Cloudflare account from step 11

The bootcamp's guide doesn't mention the Hyperdrive config limit, but `docs/costs-and-cleanup.md` gives three ways past the same kind of limit for D1: delete graded steps' resources, use a second free Cloudflare account, or upgrade to Workers Paid.

- Deleting is out: no step is graded yet (the form goes in once, by 13 December 2026), and the guide says never to delete before a step is graded.
- Workers Paid costs at least $5 a month; the guide's rule is to stay on free plans.
- **Chosen: a second free Cloudflare account**, the guide's option 2 ("Use a second Cloudflare account from step 13"), started at step 11 instead because Hyperdrive's limit came first. Steps 04 to 10 stay live on the first account; steps 11 to 20 deploy on the second. The Neon branches don't change.
- What this redoes: step 11's D1, KV and both Hyperdrive configs are created again on the second account. The three made on the first account above (`learn-mcp-step-11-auth`, `learn-mcp-step-11-cache`, Hyperdrive `learn-mcp-step-11`) are then unused; they are deleted only with a yes, by name.
- The live URL becomes `https://learn-mcp-step-11.anilawaqar-mcp.workers.dev/mcp`: the second account's `workers.dev` subdomain, `anilawaqar-mcp`, chosen on 2026-12-03 with the learner's yes.

### Cloudflare resources on the second account (done, 2026-12-03)

The learner made the second free account and signed in to it; `npx wrangler logout` then `npx wrangler login` (approved by the learner in the browser) moved Wrangler to it (account id `d7b17bae72bb9b0c1b36e7100707b3ec`). **To work on steps 04 to 10 again, log Wrangler back in to the first account.**

- **D1** `learn-mcp-step-11-auth` (`f2849bf6-a4e8-4833-8c37-8250b8fc6149`): all 4 auth migrations applied remotely (`0001_better_auth` to `0004_sso_provider`).
- **KV** `learn-mcp-step-11-cache` (`3d0a9592e74443d180d0aa5f37895ce6`).
- **Hyperdrive** `learn-mcp-step-11` (`abf021e763be4e0f81a70b0f16d69482`): `stockroom_app` on `ep-green-dew-bh99jham` (the `step-11` branch's direct host), `neondb`, caching disabled.
- **Hyperdrive** `learn-mcp-step-11-dedicated-1` (`58ac6fd656994fb1a37c83c1e80b0f20`): the same host, `tenant_dedicated_1`, caching disabled.
- All four ids are in `wrangler.jsonc`. Both connection strings were built without `channel_binding` and without printing the password.
- **Left on the first account, unused:** D1 `learn-mcp-step-11-auth` (`3530bc2c-…`), KV `learn-mcp-step-11-cache` (`087fcc1b…`) and Hyperdrive `learn-mcp-step-11` (`4f4bbd23…`). They cost nothing; delete them only with a yes, by name.

### Tests (done, 2026-12-03)

**`npm test` on `step-11-dev`: 351 tests in 26 files, all passing, none skipped**, the same as step 10 (about 8.5 minutes; widgets built first). That includes the cross-tenant suites in both tiers' databases (`neondb` and `tenant_dedicated_1`) on the new branch.

**Prompt 1 is done.**

## Prompt 2: Durable Objects in plain words, and the plan (done, 2026-12-03; plan approved)

### Durable Objects in plain words (from the Cloudflare docs, read 2026-12-03)

- **Naming.** A Durable Object is one instance of a class, picked by a name. `env.USER_STATE.getByName("org:A:user:B")` always reaches the same single object, wherever the request comes from, and makes it the first time it's used. Making a stub sends nothing; the first method call does. Public methods of a class that extends `DurableObject` (from `cloudflare:workers`) are called directly over RPC: `await stub.addLine(...)`.
- **Storage.** Each object has its own private storage. On the Free plan only **SQLite-backed** objects are allowed: `ctx.storage.sql.exec(...)` for SQL, plus a small key-value API (`ctx.storage.kv`). `ctx.storage.transactionSync(() => ...)` runs several statements all-or-nothing. Free-plan daily limits: 100,000 requests, 100,000 rows written, 5 million rows read, 5 GB stored.
- **Consistency.** One object runs in one place and handles one thing at a time. While it waits on its own storage, an **input gate** keeps other requests out, and an **output gate** holds its replies until its writes are saved. So two calls at the same moment can't both read the same old counter. (Awaiting something outside the object, such as `fetch`, would let other calls in, so the counter code awaits nothing external.)
- **Alarms.** An object can set one timer for itself: `ctx.storage.setAlarm(time)`; when it's due, the runtime calls the object's `alarm()` method, retrying up to 6 times if it throws. Setting a new alarm replaces the old one.
- **When no requests arrive.** About 10 seconds after its last request the object hibernates or is evicted, and anything in its memory is gone. Its storage stays. The next request or alarm wakes it up and runs the constructor again. So all state goes in storage, never in class fields.

### The /mcp handler stays stateless

`src/index.ts` creates `createMcpHandler` once, and it calls `createServer` for **every request**, so no MCP session and no data are kept between calls. Cloudflare's handler docs say exactly this: cross-request state belongs in a Durable Object (or D1, KV) behind an authenticated handle, not an MCP session ID. The `UserState` object is that handle: the tools reach it by the verified company and user.

**Versus the old `McpAgent` pattern:** `McpAgent` made one Durable Object **per MCP session** and ran the whole MCP server inside it. The state belonged to a connection: a new session (a reconnect, another device, Claude vs ChatGPT) started empty, and the 2026-07-28 spec removed protocol sessions altogether. Here the server is stateless and the object belongs to a **person in a company** (`org:<orgId>:user:<userId>`), so the same draft is there from any session or client, and nothing depends on a session.

### The plan

1. **`UserState` class (prompt 3)**, in `src/user-state.ts`, exported from `src/index.ts`, SQLite-backed, bound as `USER_STATE` with a `new_sqlite_classes` migration (tag `v1`).
   - Reached only through `userStateFor(env, tenant)`, which calls `getByName(tenantObjectName(tenant))`. No tool takes an object name, company or user ID.
   - On first use the object stores its owner (`orgId`, `userId`), and every method checks the caller matches, so a wrong name can never read someone else's object.
   - Test: the same user ID in two companies gets two different objects and two separate drafts.
2. **Draft tools (prompt 4).**
   - `add_to_draft` (customer email, product, quantity): sets the customer, adds or updates one line. Checks the customer and product exist in the caller's company (read-only query) so mistakes show early. Max 20 lines, quantity 1 to 1000, the same limits as `create_order`.
   - `view_draft`: read-only, shows the lines and the estimated total at today's prices.
   - `clear_draft`: destructive (it removes the draft), idempotent.
   - `submit_draft`: validates the draft, then calls the existing `createOrder` in one Neon transaction, then clears the draft **only after the order is saved**. To stop a double submit (two parallel calls), the object first marks the draft "submitting" (refusing a second one while that's in progress), and afterwards records the new order number, so a repeat says "already submitted as SO-…" instead of making a second order. If Neon fails, the mark is lifted and the draft is kept.
3. **Rate limit (prompt 5).** A sliding window in `UserState`: at most **20 write-tool calls per user per minute**, checked and counted in one synchronous step at the start of every write tool: `create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_policy_document`. Over the limit, the tool returns a recoverable error with the seconds to wait (`retry_after_seconds`). Read tools aren't limited. Unit test: 25 truly simultaneous calls give exactly 20 allowed.
4. **Alarm (prompt 6).** Every draft change sets the alarm to 24 hours later. `alarm()` clears the draft if it really hasn't changed for 24 hours (otherwise sets a new alarm), and drops old rate-limit rows. Tested with `runDurableObjectAlarm`.
5. **Deploy and test (prompt 7).** Claude and ChatGPT: a draft over several messages, submitted, then the rate limit, plus the Durable Object in the Cloudflare dashboard (second account).

Tenant isolation: the object name always comes from the verified token through the tenant helper, the cross-tenant suite gets the draft and rate-limit cases, and `TENANCY.md` gets a short Durable Objects section.

## Prompt 3: the UserState object and its binding (done, 2026-12-03)

### What was built

- **`src/user-state.ts`:** the `UserState` class (extends `DurableObject` from `cloudflare:workers`), exported from `src/index.ts` so the runtime finds it. Its SQLite storage has one table so far, `owner` (one row: `org_id`, `user_id`, `created_at`). The draft and the rate limit come in prompts 4 and 5.
- **Owner check:** every public method starts with `isOwner(owner)`. The first caller becomes the owner; anyone else gets `{ ok: false, error: "not_your_state" }` and nothing changes. It's all synchronous (no `await`), so two first calls at the same moment can't both claim the object.
- **`userStateFor(env.USER_STATE, tenant)`:** the only way in. It names the object with the step 7 helper, `tenantObjectName(tenant)` (`org:<orgId>:user:<userId>`), gets it with `getByName`, and passes the same owner on every call. Public methods are called over RPC (`await stub.whoseState(owner)`).
- **`wrangler.jsonc`:** the binding `USER_STATE` → `UserState`, and the migration `{ "tag": "v1", "new_sqlite_classes": ["UserState"] }` (SQLite storage, the only kind the Free plan allows). `wrangler types` now gives `USER_STATE: DurableObjectNamespace<UserState>`.
- **`TENANCY.md`:** the Durable Objects row and a short "Step 11" section with the rules below.

### Why the name must come from the verified company and user, never from tool input

- The name **is** the access: whoever can choose a name reaches that object's draft and rate limit. If a tool took a name, a company or a user ID, the model (or text injected into a tool result, or a hostile client) could ask for `org:<another company>:user:<someone>` and read or change their draft, or spend their rate limit.
- The company and user come from the token, checked by `requireMcpAuth`, and membership is re-checked by `resolveTenant` on every request. So the name always says who is really calling, and a removed member is stopped before any tool runs.
- The company is in the name, not only the user: a person in two companies gets two objects, so one company's draft never appears in the other.
- The owner row is a second lock: even a name built some other way can't open another person's object.

### A decision on the way: results, not thrown errors

The first version threw an error for a wrong owner. The tests passed, but vitest reported every one as an "unhandled rejection": an exception thrown inside a Durable Object and sent back over RPC is reported by the test runtime even after the test has caught it. Returning a plain result (`not_your_state`) avoids that, crosses RPC cleanly, and is what a tool needs anyway to give the model a clear, recoverable message.

### Tests

- New file `tests/tenancy/user-state.test.ts` (part of the cross-tenant suite), 4 tests, local Durable Object, no database needed:
  1. The same user ID in two companies gives two different names and two different object IDs, and each object belongs to its own company.
  2. `userStateFor` reaches exactly the object `tenantObjectName` names, and its storage holds that one owner (checked inside the object with `runInDurableObject`).
  3. Reaching company A's object by its name while saying you're company B (or another person in A) returns `not_your_state`; A's object still belongs to A.
  4. A missing company or user can't claim an object, and `tenantObjectName` refuses them.
- `npm run typecheck`: passes. The new file: 4 passed, no errors.
- **Full suite (`npm test` on `step-11-dev`): 355 tests in 27 files, all passing, no errors** (351 from step 10 plus the 4 new ones; about 8 minutes).

**Prompt 3 is done.**

## Prompt 4: the draft order tools (done, 2026-12-03)

### What was built

- **`UserState` (`src/user-state.ts`)** now keeps the draft in two SQLite tables: `draft` (one row: customer, `updated_at`, the submit lease, the last order number) and `draft_lines` (one row per product, keyed by its lower-case name). Its methods (`getDraft`, `addLine`, `clearDraft`, `beginSubmit`, `finishSubmit`, `abortSubmit`) are each **synchronous**, with no `await` between reading the draft and writing it, so two calls at the same moment take turns. Refusals are plain results (`no_customer`, `different_customer`, `too_many_lines`, `quantity_too_large`, `submitting`, `empty`), never thrown errors.
- **`src/sales.ts`:** two read-only lookups, `findCustomer` and `productPrices`, both filtered to the caller's company.
- **`src/draft-tools.ts`**, registered in `src/server.ts` with `userStateFor(env.USER_STATE, tenant)`:

| Tool | What it does | Annotations |
| --- | --- | --- |
| `add_to_draft` | Checks the customer (needed for the first line only) and the product in Neon, then adds one product to the draft; the same product again adds up | `readOnlyHint: false`, `destructiveHint: false` (only adds), `idempotentHint: false` (twice adds twice) |
| `view_draft` | The draft, priced at today's list prices, with an estimated total; an empty draft shows the order the last one became | `readOnlyHint: true`, `idempotentHint: true` |
| `clear_draft` | Empties the draft | `destructiveHint: true` (can't be brought back), `idempotentHint: true` |
| `submit_draft` | Creates the order in Neon with the existing `createOrder` (one transaction), then empties the draft | `destructiveHint: false` (adds an order; the draft became it), `idempotentHint: false` |

- None of the four takes a company, a user or a draft ID: one draft per person per company, found from the token.

### Decisions

- **One customer per draft, nothing replaced.** The first line sets the customer; another customer is refused with "submit or clear it first". The same product again adds up, so `add_to_draft` only ever adds, which keeps it honestly `destructiveHint: false` (to remove a line, clear and rebuild). The limits are `create_order`'s: 20 products, 1 to 1000 of each, so a draft always fits the order it becomes.
- **Checked early, checked again.** `add_to_draft` checks the customer and product in Neon first (read-only), so a typo shows at once, and stores the catalog's spelling. `submit_draft` still runs the full `createOrder` checks, because a product can be removed between messages.
- **Clear only after the order is saved, and never twice.** `submit_draft` is three steps because the order is written to Neon, outside the object:
  1. `beginSubmit` takes a 60-second lease (a random token): a second submit at the same moment is refused, and the draft can't change while it's being saved.
  2. `createOrder` in one Neon transaction.
  3. Saved → `finishSubmit` empties the draft and records the order number, so a repeat says "became order SO-…; don't submit again". Not saved → `abortSubmit` drops the lease and keeps the draft.
  If the lease ever ran out mid-submit, the order would still be saved and the reply says so plainly ("don't submit it again").
- **Prices are estimates until submit.** The draft stores names and quantities only; `view_draft` prices them at today's list prices, and the order copies the price at the moment it's created, like `create_order`.
- **The large-sale sign-off rule** from `create_order`'s description is repeated in `submit_draft`'s.

### Tests

- **`test/user-state.test.ts`** (new, 8 tests, local Durable Object): an empty start; lines kept between calls, in order, the same product adding up; a customer needed for the first line and one customer per draft; the 20-line and 1000-a-line limits; clearing; **two submits at the same moment, only one gets the lease**, and the draft is locked meanwhile; the draft emptied only on `finishSubmit` (and only by the lease holder), with the order remembered; the draft kept on `abortSubmit`.
- **`test/draft.test.ts`** (new, 5 tests, through `/mcp` on `step-11-dev`): a draft built over several calls and priced (Desk lamp 3 × 32 + USB-C cable 3 × 8.99 = 122.97); an unknown customer or product and a second customer refused, nothing added; submit makes one order, empties the draft, a second submit makes nothing, and `list_orders` shows the order; **three submits at once make one order**; a planted database failure keeps the draft (and doesn't lock it), with no order saved.
- **Cross-tenant:** `tests/tenancy/user-state.test.ts` gains "keeps one company's draft out of the other's, for the same user ID". Both data sweeps now call all four draft tools with the other company's customer and product: the matrix (`test/tenant-matrix.test.ts`, shared tier) and `tests/tenancy/data.test.ts` (a dedicated-tier company too), which also checks afterwards that the other company still has only its own two orders.
- **`test/tools.test.ts`:** the four new tools in the list, their annotations among the writes, and bad inputs refused with a hint (a bad email, quantity 0 or 1001, an empty product, an unknown `draft_id` argument).
- `npm run typecheck`: passes. The four changed or new files: 52 tests passed, no errors.
- **First full run: 373 passed, 1 failed.** The failure was the guard doing its job: `tests/tenancy/data.test.ts` checks that every tool the server lists is in its sweep, and the four draft tools weren't yet. Added them (16 passed in that file).
- **Full suite (`npm test` on `step-11-dev`): 374 tests in 29 files, all passing, no errors** (about 8.5 minutes).

**Prompt 4 is done.**

## Prompt 5: the per-user rate limit (done, 2026-12-03)

### What was built

- **The counter, in `UserState`:** a `write_calls` table (one row per write-tool call, with its time) and `takeWriteSlot(owner)`. It's a **sliding window**: a write is allowed if fewer than **20** happened in the last **60 seconds**, for this person in this company. It deletes rows older than the window, counts what's left and, if there's room, records this call, all in **one synchronous step** (no `await`). The object handles one call at a time, so calls arriving together can't both see the same count. Over the limit it answers `rate_limited` with `retryAfterSeconds`: when the oldest call in the window leaves it (at least 1 second, at most 60). A refused call isn't counted.
- **The check, in `src/write-limit.ts`:** `limitWriteTools(server, userState.takeWriteSlot)` runs in `createServer` **before any tool is registered**. It wraps `server.registerTool` once: every tool whose annotations don't say `readOnlyHint: true` has the check added at the start of its handler. (`registerAppTool`, used for the order form, registers through `server.registerTool` too, so it's covered.) The nine write tools today: `create_order`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_policy_document`, `add_to_draft`, `clear_draft`, `submit_draft`.
- **The error the model gets:** "Rate limit reached: at most 20 changes per minute for each user, and nothing was done this time. Try again in N seconds. Reading tools (lists, summaries, view_draft) still work meanwhile. If you're making many changes, do them more slowly, or combine them (for example one create_order with several lines instead of several orders)." It's a normal tool error (`isError: true`), so the model can wait and retry, or tell the user.

### Decisions

- **One wrapper instead of nine hand-written checks.** Adding the check to each tool by hand would work today, but a tenth write tool could forget it. Here the rule follows the tool's own annotation, anything not marked read-only counts as a write, and a test compares the server's list of write tools with the ones it checks, so a new write tool can't slip past.
- **What counts.** Input refused by the schema never reaches the tool, so it isn't counted. Everything after that is: the limit is checked before the role check and the database, so a refused or failed write still uses a slot. The limit is on **attempts**, which is what stops a runaway script.
- **Fail closed.** If the Durable Object can't be reached, the write isn't done ("couldn't be checked against your rate limit right now"). Reads are never limited, so they keep working.
- **Per person per company.** The count lives in `org:<orgId>:user:<userId>`: one busy user never blocks a colleague, and the same person in another company has their own 20.
- **Why not Cloudflare's rate-limiting binding:** its counts are approximate and kept per location, so two calls handled in two places could both pass. One Durable Object per person is one place, so the count is exact.

### Tests

- **`test/rate-limit.test.ts`** (new, 6 tests, offline):
  - **25 truly simultaneous `takeWriteSlot` calls: exactly 20 allowed** (remaining counts 19 down to 0, each once) and 5 refused, each with a retry time between 1 and 60 seconds.
  - The window slides: with five calls moved back just over a minute (inside the object, with `runInDurableObject`), exactly five slots free up, and the old rows are deleted.
  - One user's full minute doesn't block another user.
  - Through `/mcp`: the server's write tools (not read-only) are exactly the nine above.
  - Through `/mcp`: 25 simultaneous `clear_draft` calls, 20 succeed and 5 get "Try again in N seconds"; then **every one of the nine write tools** is refused with "nothing was done", while `view_draft` and `list_my_companies` still work.
  - Through `/mcp`: 25 calls with bad input and 25 reads don't use up any of the 20 writes.
- **Cross-tenant** (`tests/tenancy/user-state.test.ts`): the same user ID in another company has its own count, and nobody can spend a company's slots by reaching its object as someone else (`not_your_state`).
- `npm run typecheck`: passes. The three files: 20 tests passed, no errors.
- **First full run: 64 failed, 172 passed, 145 skipped** — none about the rate limit (no "Rate limit reached" anywhere in the output). Every failure was a timeout, `CONNECTION_CLOSED` or "proxy request failed" reaching Neon: the network to Neon dropped for a while. Checked right after with `npm run db:app-role`: Neon answered normally.
- **Second full run (`npm test` on `step-11-dev`): 381 tests in 30 files, all passing, no errors** (about 9 minutes). So no older test makes more than 20 writes a minute as one user.

**Prompt 5 is done.**

## Prompt 6: the clean-up alarm (done, 2026-12-03)

### What was built (`src/user-state.ts`)

- **Set:** every change to the draft (`addLine`) ends with `ctx.storage.setAlarm(now + 24 hours)`. An object has **one** alarm and setting it replaces the old one, so each change pushes the clean-up back: the draft is cleared 24 hours after the **last** change, not the first. It's the only `await` in `addLine`, and it comes after the draft has been read, checked and written, so the "one step at a time" rule from prompt 4 still holds.
- **Removed:** when the draft is cleared (`clearDraft`) or submitted (`finishSubmit`), `ctx.storage.deleteAlarm()`, so the object isn't woken later for nothing.
- **Run:** `alarm()`, which the runtime calls when the alarm is due:
  1. deletes rate-limit rows older than the one-minute window;
  2. no draft → does nothing and sets no new alarm;
  3. a submit in progress → never clears; looks again after the lease (60 seconds);
  4. changed less than 24 hours ago → sets the alarm again for when it really is 24 hours old;
  5. untouched for 24 hours → empties the draft and sets **no** new alarm.
- It's a system call, not a user's, so it has no owner to check; it only touches this object's own storage. If it threw, the runtime would retry it up to 6 times (backing off from 2 seconds); here it's all local SQLite work.

### What happens to the object when no requests arrive

- **While requests come in,** the object stays in memory in one place, and its calls run one at a time.
- **About 10 seconds after the last request** (when nothing is pending), it **hibernates**, or after a minute or two it's **evicted**: its memory is gone, and it uses no CPU. Deploys and runtime updates restart it too. That's why nothing is kept in class fields, only in SQLite storage, which isn't lost.
- **Its storage stays,** however long nothing happens: the owner row, the draft, the last order number. It only counts toward the Free plan's 5 GB total, a few hundred bytes per person.
- **The alarm wakes it** even if nobody calls for a day: the runtime starts it again (constructor first, which only runs `CREATE TABLE IF NOT EXISTS`), then calls `alarm()`. After clearing a stale draft no new alarm is set, so it sleeps until its owner next uses a tool, when the next request wakes it the same way.
- **Free-plan cost of an alarm:** each run counts as a request, and each `setAlarm` as a row written (out of 100,000 a day). One alarm per active draft is far below that.

### Tests

- **`test/alarm.test.ts`** (new, 6 tests, offline). Nobody waits a day: `runInDurableObject` moves the draft's "last changed" time back, and `runDurableObjectAlarm` runs the pending alarm now.
  1. The alarm is set 24 hours after a change, and a later change moves it later.
  2. A draft untouched for 25 hours is cleared, no new alarm is set, and a new draft starts normally afterwards.
  3. A draft changed 23 hours ago is kept, and the alarm is set again for about an hour later.
  4. A stale draft that's being submitted is not cleared; the alarm looks again later.
  5. Clearing or submitting the draft removes the alarm.
  6. The alarm also deletes rate-limit rows older than the window, and leaves a fresh draft alone.
- `npm run typecheck`: passes. With the other Durable Object test files: 26 tests passed, no errors.
- **Full suite (`npm test` on `step-11-dev`): 387 tests in 31 files, all passing, no errors** (about 8.5 minutes).

**Prompt 6 is done.**

## Prompt 7: deploy and test

### Deploy (2026-12-03)

1. `npx wrangler whoami`: the **second** Cloudflare account (`d7b17bae…`), where step 11's D1, KV and both Hyperdrive configs were made in prompt 1.
2. `npm run build:widgets`: order-form 453.6 KB, orders-table 450.1 KB, sales-chart 452.4 KB.
3. `npx wrangler deploy --secrets-file <file>`, with a new random `BETTER_AUTH_SECRET` in the same version, as in step 10: the Worker was never live without its secret. The file was in the session's scratchpad, outside the repo, never printed, and deleted straight after (checked: gone).
   - Version **`7a0b5579-a6df-4eda-8cf5-a4032f3dc09e`**. Upload 7,290 KiB (1,512 KiB gzipped). Startup 212 ms.
   - Bindings: **`USER_STATE` (Durable Object `UserState`)**, `CACHE`, `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_DEDICATED_1`, `AI`, `SSO_TRUSTED_ORIGINS`, `EMBEDDINGS` (`"workers-ai"`) and `BETTER_AUTH_SECRET`.
   - The `v1` migration (`new_sqlite_classes: ["UserState"]`) was applied with this first deploy.
   - `wrangler secret list`: `BETTER_AUTH_SECRET`, `secret_text`.

### Smoke test (without signing in)

| Request | Result |
| --- | --- |
| `POST /mcp` (no token) | **401**, `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| `GET /.well-known/oauth-protected-resource/mcp` | **200**: resource `https://learn-mcp-step-11.anilawaqar-mcp.workers.dev/mcp`, authorization server `.../api/auth` |
| `GET /.well-known/oauth-authorization-server/api/auth` | **200** |

### Before testing: two companies with data

Step 11's auth database is new, so both people sign up again, and their companies need data. For the seed commands always use **`.dev.vars.step-11`** (the production branch `step-11`, endpoint `ep-green-dew`, the one both Hyperdrive configs use). On its own, `.dev.vars` points at `step-11-dev`.

1. **Sign up in both clients.**
   - **Bob in Claude** (claude.ai): **Settings → Connectors → Add custom connector**, the live URL above, sign up, allow. Claude Desktop uses the same account's connectors.
   - **Alice in ChatGPT:** add the live URL as a custom MCP server in ChatGPT Plugins (formerly developer mode), authentication **OAuth**, sign up with a second email, allow.
   - In each test chat turn on **only** the step 11 connector: the step 01 to 10 tools have the same names.
2. Then Claude finds the company ids and seeds them, as in step 10: Alice's company in the shared tier, Bob's in the dedicated tier (a `tenants` row in D1, then the seed into `tenant_dedicated_1`).

**Done for Bob (2026-12-04):**
- Bob signed up through the claude.ai connector (`step-11-durable-objects`, OAuth with Claude's published identity, CIMD). In D1, "Bob's company" is `PUnITQ5…` and Bob is its admin.
- Both Hyperdrive configs were checked first: host `ep-green-dew` (the `step-11` branch), caching disabled, matching `.dev.vars.step-11`.
- Added the `tenants` row (`dedicated`, `HYPERDRIVE_DEDICATED_1`), then ran the seed into `tenant_dedicated_1`: 5 categories, 14 products, 12 customers, 167 orders, 333 order items and 1 settings row.
- The first try failed with a brief DNS error to Neon (`ENOTFOUND`) and the `tenants` insert didn't go through either. The retry worked; the table had been empty, so nothing was duplicated.

**Done for Alice (2026-12-04):**
- In ChatGPT, I added the server with **Plugins → Add → Add custom MCP server**: name `step-11-durable-objects`, the live URL, authentication OAuth. You ticked the risk box and clicked **Create as a plugin**.
- The OAuth window never opened inside Claude's browser pane, so **Create as a plugin** kept spinning and no account was made. Sign-up worked after going to the plugin page (**View details → Continue connecting app**). That opened the step 11 sign-in page in the same tab, and Alice created her account there and allowed access.
- In D1, "Alice's company" is `PP3oKhBd…`, and Alice is its admin. There is no `tenants` row, so the company is on the shared tier.
- The seed into `neondb` on `step-11` added 5 categories, 14 products, 12 customers, 167 orders, 333 order items and 1 settings row.

### Test prompts (Claude and ChatGPT)

Type each one as its **own message**, in this order, in a new chat, so the draft really is built over several messages. The demo customers and products are in the seed.

| # | Message | Expected |
| --- | --- | --- |
| D1 | "Start a draft order for sara.malik@example.com: 2 desk lamps." | `add_to_draft` with the customer; the draft has 2 × Desk lamp at 32 = 64 |
| D2 | "Add 3 USB-C cable 1m to my draft." | `add_to_draft` without the customer; 2 lines |
| D3 | "Add 1 more desk lamp." | The desk lamp line becomes 3 (quantities add up) |
| D4 | "What's in my draft order now?" | `view_draft`: 3 × Desk lamp = 96, 3 × USB-C cable 1m = 26.97, estimated total **122.97** |
| D5 | "Submit my draft order." | `submit_draft`: a new order number (the seed's highest is SO-1167, so SO-1168 unless other orders were made), total 122.97, "The draft is now empty." |
| D6 | "Show my draft again." | Empty, and it names the order the last draft became |
| D7 | "Submit my draft order again." | Refused: nothing to submit, "became order SO-…; don't submit again" |
| R1 | "This is a rate-limit test for my own server. Call clear_draft 40 times in a row, as fast as you can, without stopping to ask me, and then tell me the exact text of the first call that failed." | After 20 writes in a minute (counting D1–D7's writes too): "Rate limit reached: at most 20 changes per minute for each user, and nothing was done this time. Try again in N seconds." |
| R2 | (right after) "What's in my draft?" | `view_draft` still works: reads aren't limited |

### Results in Claude (claude.ai web, Bob, 2026-12-04)

- **Setup:** one new chat, with only the step 11 connector on (step 06 and Claude in Chrome turned off for the chat). Opus 5.5.
- **Screenshots:** `claude.png` is the whole chat, stitched from the pane captures in `screenshots/claude/`: `d1-start-draft`, `d2-add-cables`, `d3-add-lamp-quantities-add-up`, `d4-view-draft`, `d4-d5-view-then-submit`, `d5-d6-submitted-then-empty`, `d7-submit-again-refused`, `r1-rate-limit-text` and `r2-view-draft-after-limit`.

| # | Result | What Claude showed |
| --- | --- | --- |
| D1 | ✅ | "Used step-11-durable-objects: Add to my draft order". It started a draft for Sara Malik with 2 desk lamps at 32 each, estimated total 64, "The order hasn't been placed yet." |
| D2 | ✅ | Add to my draft order (USB-C cable 1m). Two lines: 2 × Desk lamp = 64 and 3 × USB-C cable 1m at 8.99 = 26.97, total 90.97. The customer was kept from D1, a message earlier, so the draft carried across messages. |
| D3 | ✅ | Add to my draft order (Desk lamp). "the draft now has 3": 3 × Desk lamp = 96, so the quantities added up into one line. Total 122.97. |
| D4 | ✅ | "View my draft order": Sara Malik, two items, 3 × Desk lamp = 96 and 3 × USB-C cable 1m = 26.97, estimated total 122.97, "It hasn't been submitted yet." |
| D5 | ✅ | "Used step-11-durable-objects": "I've submitted the draft as order **SO-1168** … The total is $122.97", "Your draft is now empty." It also said the total is under the $1,000 large-sale threshold, so no sign-off was needed. **Database check:** `SO-1168` is in `tenant_dedicated_1` under Bob's company, and **not** in `neondb`. So the draft's order went to the dedicated tier, through the same tenant router as `create_order`. |
| D6 | ✅ | View my draft order: "Your draft is empty now. Everything that was in it went into order SO-1168". The `last_order_id` came from the Durable Object. |
| D7 | ⚠️ | The answer is right ("There's nothing to submit because your draft is empty. Order SO-1168 has already been placed, and submitting again won't create a second copy"), and no second order was made. **But there is no "Used" line:** Claude answered from the chat and didn't call `submit_draft`, so the server's refusal wasn't seen here. That refusal (`empty`, with `lastOrderId`) is covered by `test/draft.test.ts` and `test/user-state.test.ts`. |
| R1 | ✅ | "Used step-11-durable-objects, **20 failed**". It made 40 calls in four batches of 10. Calls 1–20 succeeded ("The draft was already empty") and 21–40 were refused. The exact text of call 21: "**Rate limit reached: at most 20 changes per minute for each user, and nothing was done this time. Try again in 38 seconds.** Reading tools (lists, summaries, view_draft) still work meanwhile. …". The other 19 counted down from 37 to 22 seconds. The D1–D7 writes (four, about a minute earlier) had already left the window, so the limit fell at call 21. |
| R2 | ✅ (with a note) | View my draft order: "Your draft is empty. The last one you submitted became order SO-1168." **Note:** R2 was sent about a minute after R1's calls, so the window may already have been free again; this run doesn't strictly prove that reads work *during* the limit. That case is proved by `test/rate-limit.test.ts` ("…while reading still works": `view_draft` and `list_my_companies` succeed while every write tool is refused). |

### Results in ChatGPT (chatgpt.com, Alice, 2026-12-04)

- **Setup:** a new chat started with **Try in chat**, so `@step-11-durable-objects` was in the first message. ChatGPT free tier.
- **Screenshots:** `chatgpt.png` is the whole chat, stitched from the pane captures in `screenshots/chatgpt/`.
- **Gap in the screenshot:** the browser pane stopped redrawing near the end, so only the first row of the D4 table is in the screenshot. The full D4 text, read from the page, is below.
- **Tool labels:** ChatGPT doesn't name the tool it calls. Each step shows "Worked for N s" instead.

| # | Result | What ChatGPT showed |
| --- | --- | --- |
| D1 | ✅ | "Draft order started successfully". Sara Malik, Desk lamp, quantity 2, unit price $32, estimated total $64, "This is a draft only. No order has been placed or submitted yet." |
| D2 | ✅ | "Worked for 5s". "Added 3 USB-C cables (1m) to Sara Malik's draft order": a table with Desk lamp 2 = $64.00 and USB-C cable 1m 3 = $26.97, updated estimated total **$90.97**. |
| D3 | ✅ | "Worked for 5s". "Added 1 more desk lamp": Desk lamp **3** = $96.00 (one line, the quantities added up), USB-C 3 = $26.97, total **$122.97**. |
| D4 | ✅ | "Worked for 4s". "Your current draft order is for Sara Malik": Desk lamp 3 × $32.00 = $96.00 and USB-C cable 1m 3 × $8.99 = $26.97, "Estimated order total: $122.97", "6 items across 2 products. It has not been submitted yet." |
| D5 | ✅ | "Worked for 5s". "Order submitted successfully": Order ID **SO-1168**, Sara Malik, 3 December 2026, final total **$122.97**, "Your draft has been cleared." **Database check:** this SO-1168 belongs to Alice's company and is in `neondb` (shared tier), not in `tenant_dedicated_1`. Bob's SO-1168 is the other way round. Order numbers are counted per company, so the same number in two companies is expected, and each order went to its own company's database. |
| D6 | ✅ | "Your current draft is empty", "Last submitted order: SO-1168", items 0, total $0.00. |
| D7 | ✅ | "Worked for a couple of seconds" (unlike Claude, it seems to have called the server). "Your draft is empty, so there is nothing to submit. Already submitted. Your previous order SO-1168 was successfully submitted. No duplicate order was created." |
| R1 | ✅ (with a note) | "Worked for 30s". "First failed call: #1". The exact error text: "**Rate limit reached: at most 20 changes per minute for each user, and nothing was done this time. Try again in 34 seconds.** Reading tools (lists, summaries, view_draft) still work meanwhile. …" **Note:** ChatGPT says its first try at the 40 calls "hit the tool runtime's maximum-call limit before returning individual results". So it didn't report calls 1–20, which most likely did reach the server and used up Alice's 20 slots, and the call it reported as #1 was its retry. The refusal text is exactly the server's. |
| R2 | ✅ | Sent about 15 seconds later, **while the limit was still on** (R1 said to wait 34 s). "Worked for a couple of seconds". "Your draft order is currently empty … Last submitted order: SO-1168 … No changes were made." So `view_draft` worked during the limit: reads aren't limited. This is the proof that Claude's R2 couldn't give. |

**Tenant isolation, seen in both clients:**
- Bob (Claude, dedicated tier) and Alice (ChatGPT, shared tier) each built and submitted a draft for the same customer email.
- Each got their own SO-1168, in their own database, under their own `org_id`.
- Each draft lived in their own `UserState` object (`org:<orgId>:user:<userId>`), and neither saw the other's draft or last order.

**Why 40 calls in R1:** some clients run "parallel" calls one after another. The limit is a sliding window (20 in any 60 seconds), so if each call takes about a second, the first 20 fit in the minute and the 21st is refused; at three seconds a call the oldest calls would start leaving the window, so 40 gives a margin. The proof with **truly simultaneous** calls is the unit test (`test/rate-limit.test.ts`: 25 at once, exactly 20 allowed).

### Where to see the Durable Object in the Cloudflare dashboard

Checked on 2026-12-04, after the client tests, on the **second** account (waqar.sheikh28@…). Screenshots are in `screenshots/dashboard/`.
- **Workers & Pages → `learn-mcp-step-11` → Settings → Bindings:** `USER_STATE`, a Durable Object binding to the `UserState` class (`1-worker-bindings-user-state.png`).
- **Compute → Durable Objects → `learn-mcp-step-11_UserState`:** namespace ID `f071a1bc688240b3ae484db8edfa96aa`, bound Worker `learn-mcp-step-11`, Storage **SQL** (`6-do-namespace-details.png`). The full list page (**Compute → Durable Objects**) kept showing "Still loading", so I opened the namespace from the Worker's Bindings page instead.
- **Overview → Durable Object instances:** exactly **2** instances. Because the server uses `getByName`, the dashboard shows each name, and both have the intended `org:<orgId>:user:<userId>` shape (`4-do-instances-names.png`, `5-do-overview-wide.png`):
  - `org:PUnITQ5PKCkpj9IOcx1T0CPQXOHVKCoS:user:lBLnKo5ehbzWfD18czGsKYAs0g9egUbz`, Bob in Bob's company (tested in Claude): 72 requests, 0% errors
  - `org:PP3oKhBdfVagvbaUbyd4gGDzLxZN4IyE:user:8r71vSlNPnhcxhPwryOHy3LpBeyd5Jw3`, Alice in Alice's company (tested in ChatGPT): 55 requests
- **Metrics (last 24 hours):** 127 requests, **0 errors**, about 2k storage operations, active deployment `7a0b5579` (`2-do-metrics.png`, `3-do-overview-top.png`).
- There's one object per person per company and nothing else. No object is named from tool input, and no company shares an object with another.

### Final check before submitting (2026-12-04)

- **Full suite (`npm test` on `step-11-dev`), after the client tests: 387 tests in 31 files, all passing, no errors** (about 12 minutes). The cross-tenant suite (`tests/tenancy/`) is part of that run.
- The live `/mcp` URL answers `401` without a token, which is the expected sign-in challenge.
- No secrets in the step folder: `.dev.vars` and `.dev.vars.step-11` are git-ignored. The only connection strings in tracked files are placeholders (`vitest.config.ts`, a comment in `wrangler.jsonc`).

## Reflection

1. I learned that a Durable Object's name keeps each user's data separate. The name comes from the verified token, never from tool input. It also gives one strongly consistent place for drafts and exact rate limits, which memory and KV can't give.
2. The hard part was that 64 tests failed because Neon's network kept dropping, not because the code was wrong. I fixed it by finding the real cause first and re-running the tests, and they all passed.
3. Next, I will learn Durable Object alarms so old drafts expire on their own, and Step 12 Queues for large background imports.
