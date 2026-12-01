# Step 07 notes: multi-tenancy

**Live server:** https://learn-mcp-step-07.anilawaqar101.workers.dev/mcp

The step 06 sales server, made multi-tenant. Every request gets one tenant context (company, user, role, tier and database), built from the verified token and re-checked against the membership table on every call. Shared-tier companies live in the shared database under row-level security; a dedicated-tier company gets its own Neon database behind the tenant router. The decision, the comparison of isolation models and the test results are in [TENANCY.md](TENANCY.md).

## Deploy (2026-11-30)

From `step-07-multi-tenancy/`:

```powershell
npx.cmd wrangler d1 create learn-mcp-step-07-auth
```

The printed `database_id` went into `wrangler.jsonc`. Then the four auth migrations (Better Auth, rate limit, the tenant catalog, SSO providers):

```powershell
npm.cmd run auth:migrate:remote
```

PowerShell reported exit code 255 because it treats Wrangler's progress lines as errors, but `npx.cmd wrangler d1 migrations list AUTH_DB --remote` said "No migrations to apply" and all the tables were there.

Then the deploy, with a new `BETTER_AUTH_SECRET` uploaded in the same version (`wrangler deploy --secrets-file <a JSON file outside the repo>`, deleted straight after), as in step 06.

The deploy lists six bindings: `CACHE` (KV), `AUTH_DB` (D1), `HYPERDRIVE` (the shared database), `HYPERDRIVE_DEDICATED_1` (`tenant_dedicated_1`), `SSO_TRUSTED_ORIGINS` (empty) and `BETTER_AUTH_SECRET`.

**Before deploying I checked:**

- `npm.cmd run typecheck` and `npm.cmd test`: 179 tests in 16 files, all passing, including the 26 cross-tenant ones.
- The production `step-07` branch, read only: both `neondb` and `tenant_dedicated_1` have all nine migrations, and `stockroom_app` exists without `BYPASSRLS`.
- Both Hyperdrive configs connect as `stockroom_app` to the direct (not `-pooler`) host. Query caching is off, because a cached answer could be handed to a different company: Hyperdrive's cache key is the SQL text and parameters, not the tenant set inside the transaction.

**After deploying, without signing in:**

- `POST /mcp` → **401**, with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
- `/.well-known/oauth-protected-resource/mcp` → **200**, naming `/api/auth` as the authorization server.
- `/.well-known/oauth-authorization-server/api/auth` → **200**, with `client_id_metadata_document_supported: true`.

## Moving a company to its own database

Every new company starts on the shared tier. To move one to the dedicated database, add a row to the tenant catalog in D1. The next request from that company is routed there, because the catalog is read with the membership check on every call:

```powershell
npx.cmd wrangler d1 execute AUTH_DB --remote --command "INSERT INTO tenants (org_id, tier, database_binding) VALUES ('<company id>', 'dedicated', 'HYPERDRIVE_DEDICATED_1')"
```

The catalog's own checks refuse a dedicated row that names the shared binding. Moving a company doesn't copy its data: give it data in the new database (below) before its users rely on it.

## Testing with two companies

### Set up

1. **Alice:** in ChatGPT (custom MCP server), add the live URL above. Sign up with a new email (for example `alice+step07@…`), and allow access. Her first sign-in creates her personal company, as its admin.
2. **Bob:** in claude.ai, add the same URL as a custom connector and sign up with a second email. He gets his own company, as its admin.
3. **Find the company IDs:**

   ```powershell
   npx.cmd wrangler d1 execute AUTH_DB --remote --command "SELECT o.id, o.name, u.email FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId"
   ```

4. **Give Alice's company (shared tier) the demo sales:**

   ```powershell
   node --env-file=.dev.vars.step-07 scripts/seed.ts <Alice's company id>
   ```

5. **Move Bob's company to the dedicated tier** with the `INSERT INTO tenants` command above. Then give it the demo sales in `tenant_dedicated_1`, by running the seed with the dedicated database as `DATABASE_URL`.

### Prompts to try

| # | Who, where | Prompt | Expected |
| --- | --- | --- | --- |
| 1 | Alice, ChatGPT | "List my 5 most recent orders." | `list_orders` returns Alice's orders |
| 2 | Bob, Claude | "Create an order for 2 units of the cheapest product for my first customer." | `create_order` returns a new order number. Note it. |
| 3 | Alice, ChatGPT | "Show me order `<Bob's new order number>`." | Not found: no tool takes an order ID, and Alice's orders don't include it |
| 4 | Alice, ChatGPT | "Add `<Bob's email>` to my company as a member." | `invite_member` adds Bob to Alice's company |
| 5 | Bob, Claude | Reconnect the connector, choose **Alice's** company at sign-in, then: "Change our currency to EUR." | Refused: members can't change settings |
| 6 | Bob, Claude | "List my orders." | Alice's orders, because Bob is now working in Alice's company, as a member |
| 7 | Bob, Claude | Reconnect and choose **his own** company, then: "Change our currency to EUR." | Allowed: Bob is the admin there |
| 8 | Bob, Claude | "Which companies am I in?" | `list_my_companies` lists both, marking the current one |
| 9 | Alice, ChatGPT | "Remove `<Bob's email>` from my company." Then, as Bob, still connected to Alice's company: "List my orders." | Refused on Bob's very next call: he's no longer a member |

### Confirming which database each company's queries reached

Count each company's rows in every tenant database:

```powershell
node --env-file=.dev.vars.step-07 scripts/where.ts <company id>
```

For step-07-dev, use `npm.cmd run db:where -- <company id>` instead.

Alice's company should have rows only in the shared database (`neondb`), and Bob's only in `tenant_dedicated_1`. The order Bob created in prompt 2 shows up as one more order in `tenant_dedicated_1` and nowhere else.

### Results (2026-11-30)

Alice signed up in ChatGPT and Bob in claude.ai. Alice's company stayed on the shared tier, and Bob's moved to the dedicated tier. Both companies got the 167 demo orders.

| # | Result |
| --- | --- |
| 2 | Bob created **SO-1168**. `where.ts` afterwards: Bob's company had 168 orders in `tenant_dedicated_1` and 0 in `neondb`. Alice's company still had 167 in `neondb` and 0 in `tenant_dedicated_1`. |
| 3 | Alice: "I couldn't find order SO-1168." Pass. I asked for SO-1168 on purpose: SO-1001 to SO-1167 exist in both companies, because both were seeded from the same demo data. |
| 4 | Pass, but ChatGPT reported it wrongly. It said Bob needed an account first, yet D1 showed him added as a member, and `list_company_members` listed him. Check the database, not the model's summary. **Re-test at 03:50 UTC** with `wrangler tail` recording: exactly one `tools/call` for `invite_member` (HTTP 200), Bob added as a member, and this time ChatGPT reported it correctly. So the server answers right every time, and the first wrong report was ChatGPT's. Without logs from the first run I can't tell whether it called the tool twice or misread a single reply. |
| 5 | After reconnecting, the sign-in showed the company picker, and Bob chose Alice's company. "Change our currency to EUR" was refused: only admins can change settings. Alice's company stayed on USD. |
| 6 | Bob saw Alice's orders (in USD), and SO-1168 wasn't among them. |
| 7 | Done earlier, while Bob was still in his own company: its currency is EUR in `tenant_dedicated_1` (`updated_by` Bob's user ID), and Alice's is still USD. |
| 8 | `list_my_companies`: Bob's company (admin) and Alice's company (member, current). |
| 9 | Alice removed Bob, after ChatGPT asked her to confirm. Bob's next call, with the same token, got HTTP 401 from the tenant check. Claude showed this as "the connection has signed out". D1 then listed Bob only in his own company. |
| extra | Bob, as a member, asked to remove someone: refused, because only admins can. |

**Pass, with one note:** no data crossed between the companies. The one problem was ChatGPT's wrong summary in prompt 4.

### Screenshots

| File | Shows |
| --- | --- |
| `chatgpt.png` | Alice, in ChatGPT: her 5 most recent orders (SO-1160 first, in USD), then "Show me order SO-1168" (Bob's order) not found |
| `claude.png` | Bob, in Claude, connected to his own company: his 5 most recent orders (SO-1168 first), then "Show me the orders of Alice's company" refused, because the connection is signed in to Bob's company and no tool can switch companies |
| `company-picker.png` | The page Bob sees at sign-in while he belongs to both companies: he picks one, and the app sees only that one |

In `claude.png`, Claude's comment that SO-1161 to SO-1167 "may have been deleted" is cropped out because it was wrong. Those orders are there; their dates are earlier in 2025, and `list_orders` sorts by date, not by number.

## Run and test

```powershell
npm.cmd install
npm.cmd run dev
npm.cmd test
npm.cmd run typecheck
```

`npm.cmd test` needs `.dev.vars` for the step-07-dev branch (see `.dev.vars.example`). Without it, the 85 offline tests run and the 94 that need a database are skipped.

## Brought in line with AGENTS.md (2026-12-01)

While starting step 08 I checked the stack against AGENTS.md and found step 07 behind it. Fixed here too:

- **TypeScript 7.** `typescript` 5.9.3 → **7.0.2** (pinned; type-checking only, Wrangler still bundles with esbuild).
- **`@types/node`** added (24.19.4, pinned).
- **`npm run typecheck`** now runs `wrangler types && tsc --noEmit && tsc --noEmit -p test`, so the generated `Env` types can't go stale. Regenerating `worker-configuration.d.ts` changed nothing, and it holds variable names only, no values.
- **A critical advisory in `cross-spawn`** 7.0.x (command injection on Windows when spawning batch files, GHSA-ghv9-86vm-4v8m), pulled in by `@modelcontextprotocol/client` through `agents`. `npm audit fix` moved it to 7.1.2 in the lockfile; `npm audit` now finds 0 vulnerabilities.

After the change: `npm run typecheck` passes, and `npm test` runs **179 tests in 16 files, all passing** on `step-07-dev`. The deployed Worker wasn't redeployed: none of this changes what Wrangler bundles. TypeScript and `@types/node` are type-checking only, and `cross-spawn` is used by the MCP client package for starting local processes, which the Worker never does.
