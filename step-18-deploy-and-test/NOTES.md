# Step 18 notes: Deploying and testing in production

**Live server:** https://learn-mcp-step-18.stockroom-fde.workers.dev/mcp (production, first deployed 2026-12-09).

**Staging:** https://learn-mcp-step-18-staging.stockroom-fde.workers.dev/mcp

This is the step 17 multi-tenant sales server. Step 18 adds staging and production environments, CI/CD, safe releases with a rollback, and a cross-client test plan.

## Prompt 1: the copy and the resources (2026-12-09)

### The copy

- **Copied** step 17's source and config: `src/`, `widgets/`, `scripts/`, `test/`, `tests/`, `db/`, `policies/`, `auth-migrations/`, `evals/`, the four design documents (`ARCHITECTURE.md`, `OBSERVABILITY.md`, `SECURITY.md`, `TENANCY.md`), `sample-import.csv`, `.dev.vars.example`, and the package, TypeScript, Vitest and Wrangler config.
- **Not copied:** the bootcamp's `README.md`, `NOTES.md`, `node_modules/`, `.wrangler/`, `dist/`, `coverage/`, step 17's `.dev.vars` files, its screenshots and its eval results (`evals/results.json` and `evals/results.md`).
- **Every `step-17` name became `step-18`:** the Worker, package and MCP server names, the skills' `server:` lines, the six queues, the Workflow, the evals' default server, and the branch and env-file names. The one `step-17` name left is in `test/entrypoints.test.ts`, which checks that a message from step 17's queue is dropped.
- `evals/manual-pass.md` is now a short note pointing to step 17's record, because those results belong to step 17's server.

### compatibility_date: 2026-12-09

Step 17 had to stay on 2026-11-30, because Wrangler 4.168.0's runtime refused newer dates. Step 18 pins **Wrangler 4.172.1** and **`@cloudflare/vitest-plugin` 1.11.1**, which share one runtime (miniflare 5.20261207.1). A throwaway Worker ran under `wrangler dev` with 2026-12-09, so step 18 uses the day it was created.

### Cloudflare resources (third account, `165b9fcf…`)

| Resource | Name | ID |
| --- | --- | --- |
| D1 (4 auth migrations applied) | `learn-mcp-step-18-auth` | `af384dfe-55b4-4055-b8dd-6c14ebc8230b` |
| KV | `learn-mcp-step-18-cache` | `5dad312c0754410499f7aad127617bfa` |
| Hyperdrive, shared (`neondb`) | `learn-mcp-step-18` | `1c0f589af6bc40338766c522b27ae2f8` |
| Hyperdrive, dedicated (`tenant_dedicated_1`) | `learn-mcp-step-18-dedicated-1` | `d4c78aea2238446590cb1c249a0ebdb6` |
| Queues | `learn-mcp-step-18-order-imports`, `-events`, `-audit`, each with its `-dlq` | |

`wrangler hyperdrive get` shows both configs on the `step-18` branch's direct host, as `stockroom_app`, with caching disabled. The account now has **6 of 10** Hyperdrive configs. Staging needs 2 more, which leaves 2 for steps 19 and 20 together.

### Neon: a new project, `learn-mcp-4` (`wild-math-17115569`)

`learn-mcp-3` has all 10 of the free plan's branches, and steps 16 and 17 are not graded yet, so the learner chose a new project: Frankfurt, Postgres 18, like step 17.

| Branch | From | Endpoint | Used by |
| --- | --- | --- | --- |
| `production` (Neon's name for the root) | | `ep-shy-star-bgo3feuu` | Only the parent of the others. It is **not** the server's production database |
| `step-18` | `production` | `ep-young-pond-bg5j6b4h` | The deployed server, through Hyperdrive |
| `step-18-dev` | `production` | `ep-holy-credit-bghtdqu7` | Local work and the tests |

- A branch can't be copied between projects, so the databases were built fresh: `tenant_dedicated_1` was created on the root, and all 17 migrations were applied there to both databases. On the two new branches, `migrate.ts --all` then gave 0 applied, 17 already applied.
- Both step branches were created with **Auto-delete: Never** (the console's default is 1 day).
- `app-role.ts` ran on both branches with a different new password on each. It logged in as `stockroom_app`: superuser false, bypasses row-level security false.
- `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` are new too, and different in each file. They live only in the git-ignored `.dev.vars` (dev) and `.dev.vars.step-18` (production).
- No company has been seeded yet: that needs a company ID, which exists only after the first sign-in to the deployed server.

### Checks

- `npm install`: 0 vulnerabilities.
- `npm run typecheck` and `npm run check:architecture`: pass.
- **`npm test` on `step-18-dev`: 663 of 663 passed, in 50 files, none skipped** (958 s). This is step 17's full suite with the same count, including the cross-tenant suite, now on step 18's own databases and the newer runtime.

## Prompt 2: the production plan (2026-12-09)

The plan is in [DEPLOYMENT.md](DEPLOYMENT.md): three environments, their resources and secrets, the domain, the pipeline, releases, and the free plan's limits. Nothing was created or deployed. What the planning found:

- **Staging would have dropped every queue message.** The queue names are constants in the code, so a second environment's queues count as unknown. Prompt 3 fixes this first.
- **The eval script can't block a release yet:** it fails only when it crashes, not when the score drops. Prompt 4 adds the gate.
- **Wrangler environments don't inherit bindings but do inherit cron triggers** (bindings checked with a dry run, triggers in the docs), so staging has to turn its cron off itself.
- **All branches share the root's owner password** until it is reset on each one.

## Prompt 3: the environments (2026-12-09)

- **No custom domain.** The learner has none, so production stays on `workers.dev`. This part of "What you will build" is not done; `DEPLOYMENT.md` says how to add one later.
- **`wrangler.jsonc` has three environments:** the top level is dev (local only, with no real resource IDs), plus `env.staging` and `env.production`. Production keeps the Worker name `learn-mcp-step-18`.
- **Queue and Workflow names now come from each environment's `RESOURCE_PREFIX`** (`src/resource-names.ts`). Before this, staging would have dropped all its queue messages.
- **Staging's own resources:**
  - D1 `learn-mcp-step-18-staging-auth` (`628a5afd-ae07-4efd-9592-048c05be78db`), 4 migrations applied
  - KV `learn-mcp-step-18-staging-cache` (`f5fe86c333344db49ce610acfa080d57`)
  - 6 queues, `learn-mcp-step-18-staging-*`
  - Neon branch `step-18-staging` (`ep-fragrant-cherry-bg1nqk8e`, from `production`, Auto-delete: Never), with its own `stockroom_app` password
  - Hyperdrive `learn-mcp-step-18-staging` (`47ad09614445407dbee570d8edb88cf6`) and `-staging-dedicated-1` (`3b8b857fb7c740598d00e458db1b2737`), caching disabled. The account now has 8 of 10.
- **Secrets:** staging's are in the git-ignored `.dev.vars.step-18-staging`. They are not on Cloudflare yet; they go up with the first deploy.
- **`npm run deploy:check`** (a dry run) shows each environment bound only to its own resources. `npm run deploy` refuses and asks for an environment.
- **New tests:** `test/environments.test.ts` checks the config file itself for shared resources and mismatched names.
- **The owner password (`neondb_owner`) was the same on every branch of `learn-mcp-4`,** inherited from the root, so staging's also opened production. The learner reset it on `step-18` (after prompt 4). Checked: the new one opens both production databases, staging's is refused there (`28P01`), and the server's own role, `stockroom_app`, still connects.
- **`npm run dev` was broken, in step 17 too:** Wrangler stopped with "you should use a local Postgres connection string", because it reads the local Hyperdrive strings from the process's environment and not from `.dev.vars`. The script now loads `.dev.vars` with Node's `--env-file`. Dev starts, and `/mcp` answers 401 without a token, as it should. Step 17's copy is unchanged.
- **Checks:** the typecheck and the architecture check pass, and **`npm test` passes 676 of 676, in 51 files** (987 s): prompt 1's 663 plus 13 new ones. A scan of the 194 files git would add found none of the values in the `.dev.vars` files.

## Prompt 4: staging live, and CI/CD (2026-12-09)

- **Staging is deployed:** `https://learn-mcp-step-18-staging.stockroom-fde.workers.dev/mcp`, version `777b547a-8703-41c4-8516-a1052c3542fb`, with its own two secrets. It has an eval user whose company holds the demo data (167 orders) and the Harbor policies, and a second user in an empty company.
- **The pipeline** is `.github/workflows/step-18-release.yml`; `DEPLOYMENT.md` explains it and lists the GitHub setup. **It hasn't run yet:** it needs a push and the secrets.
- **The eval gate** (`npm run evals:gate`, limits in `evals/gate.json`): at least 28 of 30 for tool choice and 11 of 11 through the connector. An incomplete run is blocked too. `test/eval-gate.test.ts` (7 tests) checks it without the API.
- **`npm run smoke` passes on staging,** including the live check that the second company sees none of the first one's orders.
- **The cross-tenant suite passes against staging's databases:** 72 of 72 in 8 files (276 s). The order counts before and after were the same. It leaves its test companies' rows in staging's `audit_log`, which holds no business data.
- **Neon branch `step-18-ci`** (`ep-holy-smoke-bgigrylq`, from `production`, Auto-delete: Never), so `learn-mcp-4` has 5 of 10 branches.
- **The evals pass against staging, with the gate on** (2026-12-09 16:57 UTC, `evals/results.md`): 30 of 30 for tool choice and 11 of 11 through the connector, the same as step 17. The run cost about **US$1.12**, and the pipeline pays that on every push to `main` that changes step 18, so it's worth pushing finished work together.
- **Full test run before the commit (2026-12-10):** 682 of 683 passed in 52 files. The one failure was a 30-second timeout in `tests/tenancy/skills.test.ts`, not a wrong result; that file passed alone right after (5 of 5). The run was slow (17 minutes, on a laptop far from the database), so a green run of all 683 is still owed: the pipeline's `test` job will show it.

### The first production deploy (2026-12-09)

Done by hand after staging passed the smoke test, the cross-tenant suite and the evals: version `89dae3bf-8cce-4adc-a435-60fc0b74d101`, with its own two secrets, both different from staging's.

- **`npm run smoke` passes on production,** as a test user whose company holds the demo data (167 orders).
- **The environments don't accept each other's tokens:** staging's token gets 401 on production, and production's gets 401 on staging.
- **The queues work in both:** each server's tool calls reached its own `audit_log` through its own audit queue. This is what the fixed queue names would have broken on staging.
- The deploy came from the working folder, before the code was committed.

### GitHub setup (2026-12-09)

- Environments `ci`, `staging` and `production` exist in the fork. `staging` and `production` accept deployments from `main` only.
- All 21 secrets are set: 4 in `ci`, 11 in `staging`, 6 in `production`, the same names the workflow asks for. 18 were uploaded from git-ignored files with the GitHub CLI. The learner added the two Cloudflare tokens and the Anthropic key.
- `production` has the learner as required reviewer, with self-review allowed, so a run waits for approval before it deploys there.

### The pipeline's first run (2026-12-09 UTC, commit `29b9000`)

[Run 48422848868](https://github.com/AnilaWaqar/learn-mcp/actions/runs/48422848868):

- **`test` passed:** 683 of 683 tests in 52 files, the green full run that was still owed.
- **`staging` passed:** deployed version `27c68484-ed39-4d1a-b595-38ab560c7e9d`, then the smoke test with the live cross-company check, the cross-tenant suite on staging's databases, and the evals with the gate: 30 of 30 for tool choice, 11 of 11 through the connector, about US$1.12. So staging's Cloudflare token has enough permissions.
- **`production` waited for approval,** then passed: the learner approved it, the databases needed no migration, version `fde9dcf1-8221-4e8b-b63e-1552b0a18bd9` was deployed and the smoke test passed. The version it replaced is `89dae3bf-8cce-4adc-a435-60fc0b74d101`, the first deploy by hand.

## Prompt 5: the cross-client test plan (2026-12-10)

`TEST-PLAN.md` has 40 checks in 6 parts, covering all 32 tools production lists and the 4 widgets, with a column for each of claude.ai, Claude Desktop and ChatGPT. Claude Desktop was not run: the submission checklist asks for claude.ai or Claude Desktop. Results and problems are recorded in the plan itself.

**claude.ai (2026-12-10):** 40 of 40 checks pass. All four widgets appeared, every confirmation form held the action until the learner typed the word, and a removed member's token got 403 on the next call.

**ChatGPT (2026-12-10, free plan):** 40 of 40 checks pass, with all four widgets. ChatGPT has no confirmation form, so the server's two-call fallback asked in the chat, and the learner typed each word. ChatGPT also asks its own "Allow once" before most changes. Two things it showed, both in `TEST-PLAN.md`: it flags the description of `approve_report` as a "Suspicious Instruction", and in the fallback the model can reuse an earlier yes.

**What the plan found:** production's sign-in can fail with HTTP 503, because checking a password needs more than the free plan's 10 ms of CPU. Details are under "Problems found" in `TEST-PLAN.md`.

## Prompt 6: releases and the practice rollback (2026-12-10)

`RELEASE.md` is the release checklist: versioning, what to check first, everyone at once or 10% first, what to watch afterwards, and rollback. `CHANGELOG.md` starts with 1.0.0.

**Practice rollback, on staging:** back to version `777b547a` in 9.5 seconds, then forward to `27c68484`. The smoke test passed before, between and after. Production wasn't touched. The gradual rollout commands were only dry-run.

## Reflection

- **What I learned:** I learned to test every change on staging first, so faulty code doesn't reach customers.
- **What was hard and how I got past it:** Sign-in on production failed with a 503 error. I waited and tested again, and it worked. The cause was the free plan's CPU limit, so it isn't fully solved yet.
- **What I will learn next on my own:** I will practise rolling back the server after a database change, because a rollback brings back the old code but not the old data.
