# Deployment: dev, staging and production

**Status (2026-12-09):** the environments are built, staging and production are live, and the pipeline has released to both (first run 2026-12-09 UTC). The release process is in `RELEASE.md`.

## The three environments

| | Dev | Staging | Production |
| --- | --- | --- | --- |
| Purpose | Local work and tests | Every change lands here first; evals and release checks run here | Paying customers |
| Runs on | `wrangler dev` on your computer, never deployed | Worker `learn-mcp-step-18-staging` | Worker `learn-mcp-step-18` |
| Wrangler config | Top level | `env.staging` | `env.production` |
| Deployed by | Nobody | CI, on a push to `main` that passes the tests | CI, after the release checks and your approval |
| Data | Demo and test companies | Demo and test companies, never a copy of customers' data | Real companies |

### Resources

Nothing that holds data, messages or secrets is shared between environments.

| Resource | Dev | Staging | Production |
| --- | --- | --- | --- |
| D1 (sign-in) | Simulated locally | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` |
| KV (settings cache) | Simulated locally | `learn-mcp-step-18-staging-cache` | `learn-mcp-step-18-cache` |
| Neon branch, with `neondb` and `tenant_dedicated_1` | `step-18-dev` | `step-18-staging` | `step-18` |
| Hyperdrive | None: direct local connection | `learn-mcp-step-18-staging`, `-staging-dedicated-1` | `learn-mcp-step-18`, `-dedicated-1` |
| Queues | Simulated locally | 6, `learn-mcp-step-18-staging-*` | 6, `learn-mcp-step-18-*` |
| Durable Object `UserState` | Simulated locally | Staging Worker's own namespace | Production Worker's own namespace |
| Workflow | Simulated locally | `learn-mcp-step-18-staging-generate-sales-report` | `learn-mcp-step-18-generate-sales-report` |
| Workers AI | Real model, shared account quota | The same | The same |
| Hourly cron (event sweep) | Off | Off, see Limits | On |

Durable Object namespaces and Workflows are created by the first deploy. The Neon branch called `production` is only the parent of the others; the server's production data is on `step-18`.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Runs dev locally |
| `npm run deploy:check` | Dry run of both deploys: prints each environment's bindings and uploads nothing |
| `npm run auth:migrate:staging`, `auth:migrate:production` | D1 migrations |
| `npm run db:migrate:staging`, `db:migrate:production` | Neon migrations, both databases |
| `npm run deploy:staging`, `deploy:production` | Deploys that environment |
| `npm run deploy` | Refuses, and asks you to choose one |

## What had to change in the code

1. **Queue names were fixed in the code (fixed in prompt 3).** `src/imports.ts`, `src/event-delivery.ts` and `src/audit.ts` compared the incoming queue's name with a constant such as `learn-mcp-step-18-audit`. Staging's queues have other names, so staging would have dropped every import, event and audit message as "unknown". Now each environment sets a `RESOURCE_PREFIX` variable, and `src/resource-names.ts` builds the exact queue and Workflow names from it. An unknown queue is still refused, and an unknown prefix stops the Worker from starting.
2. **Evals didn't fail on a low score (fixed in prompt 4).** `scripts/evals.ts` exited with an error only when it crashed. `npm run evals:gate` now fails below `evals/gate.json`.
3. **The evals defaulted to production (fixed in prompt 3).** `DEFAULT_SERVER` is now staging.

`test/environments.test.ts` reads `wrangler.jsonc` and fails if staging and production share a resource, if an environment's bindings or queue settings differ, if a name doesn't match the code, or if the top level gets a real database or cache ID.

## Wrangler rules this plan relies on

Checked on 2026-12-09 with a dry run of Wrangler 4.172.1, and in the [environments docs](https://developers.cloudflare.com/workers/wrangler/environments/):

- **Bindings and `vars` are not inherited.** D1, KV, Hyperdrive, AI, queues, Durable Objects, Workflows and `vars` are written out in full in each environment.
- **`triggers` are inherited**, so staging must set `"crons": []` itself.
- **A deploy without `--env` uses the top level.** Wrangler only warns. So the top level is named `learn-mcp-step-18-dev` and holds no real resource IDs, and every script names its environment. `npm run deploy` stops with a message asking for `deploy:staging` or `deploy:production`.

## Secrets

| Secret | Where | Notes |
| --- | --- | --- |
| `BETTER_AUTH_SECRET`, `CONFIRM_STATE_KEY` | `wrangler secret put --env <env>` | Different in each environment, so a cookie or confirmation from staging is useless in production |
| Database password of `stockroom_app` | Inside each Hyperdrive config | The Worker holds no connection string |
| Neon owner connection strings | Git-ignored `.dev.vars.*` files, and GitHub environment secrets for migrations | Never given to the Worker |
| Cloudflare API token | GitHub environment secrets | Limited to this account. The production token is only in GitHub's `production` environment, which a job can't read before approval |
| `ANTHROPIC_API_KEY` and the eval user | GitHub `staging` environment secrets | A key made only for the evals, with a spending limit |

All Neon branches in `learn-mcp-4` start with the same `neondb_owner` password, inherited from the root. **The owner password on `step-18` was reset on 2026-12-09,** so staging's password no longer opens production. The dev, staging and CI branches still share one, and hold only demo and test data.

## The custom domain

**Decided (2026-12-09): no custom domain.** The learner has none, so production is `https://learn-mcp-step-18.stockroom-fde.workers.dev`. That part of the step is not done. To add one later:

- Cloudflare needs an active zone for the domain ([custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)). Production then gets `"routes": [{ "pattern": "mcp.<domain>", "custom_domain": true }]` and `"workers_dev": false`, so there is one address only.
- The server takes its OAuth issuer and token audience from the request's address. **Changing the address later makes every client reconnect**, because their tokens are for the old address.

## The pipeline

`.github/workflows/step-18-release.yml` (written in prompt 4):

1. **`test`, on every push that touches step 18:** typecheck, architecture check, and all tests on the CI-only Neon branch, `step-18-ci`. Pushes that change only `NOTES.md` or a screenshot are skipped.
2. **`staging`, on `main` if the tests pass:** migrate staging (D1 and both Neon databases), deploy it, then run the release checks:
   - `npm run smoke`: no token is refused, sign in, list tools, one read, and a second company sees none of the first one's orders
   - `npm run test:tenancy`: the cross-tenant suite, on staging's databases
   - `npm run evals:gate`: blocks below the scores in `evals/gate.json`
3. **`production`, after your approval:** refuse if `main` has newer step 18 code, migrate, deploy, smoke test.

### Setting it up on GitHub

Repo **Settings > Environments**. Each environment has its own secrets, under the same names.

| Secret | `ci` | `staging` | `production` |
| --- | --- | --- | --- |
| `DATABASE_URL`, `DATABASE_URL_DEDICATED_1` | Yes | Yes | Yes |
| `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, `..._HYPERDRIVE_DEDICATED_1` | Yes | Yes | |
| `CLOUDFLARE_API_TOKEN` | | Yes | Yes, a different token |
| `ANTHROPIC_API_KEY` | | Yes | |
| `EVAL_EMAIL`, `EVAL_PASSWORD`, `EVAL_CLIENT_ID` | | Yes | Yes, a production test user |
| `SMOKE_OTHER_EMAIL`, `SMOKE_OTHER_PASSWORD` | | Yes | |

- **Protection rules.** `production`: **Required reviewers**, with yourself, and leave "Prevent self-review" off, or you can't approve your own push. `staging` and `production`: allow deployments from `main` only.
- **The Cloudflare tokens,** one each for staging and production, expire on **2027-03-10**: make new ones before then, or deploys fail. They start from the "Edit Cloudflare Workers" template, limited to this account. Added: D1 Edit, Queues Edit, Hyperdrive Read, Workers AI Read. Removed, because this server doesn't use them: Zone routes, R2, Pages, Containers, Builds, Agents. The first run showed that this is enough.
- **A limit of these tokens:** their permissions cover the whole account, so staging's token could also change production's Worker. Two tokens let you revoke one alone, but they don't isolate the environments. For a real client, put production in its own Cloudflare account.
- **Administrators can still bypass the approval** (a checkbox on the `production` environment). Untick it to make the approval binding for everyone.
- **The first production deploy was by hand** (2026-12-09), because the Worker needs its secrets and a test user before the pipeline can check it.

## Releases and rollbacks (prompt 6)

The checklist is `RELEASE.md`, and `CHANGELOG.md` lists the releases. The rules behind them:

- **The first deploy of each environment is a full `wrangler deploy`,** because it creates the Durable Object class. Later releases can upload a version and give it 10% of requests, then 100%.
- **A rollback changes code only.** It doesn't undo data, migrations or resources, and Cloudflare blocks it across a Durable Object class change ([rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)).
- **So migrations only add at first.** Add the new column, deploy the code that uses it, and remove the old one in a later release. The previous version must always work with the current schema.

## Limits on the free plan

| Limit | Before staging | Step 18, all environments | Steps 19 and 20 |
| --- | --- | --- | --- |
| Hyperdrive configs, 10 per account | 6 | 8 | Need 4, only 2 left: **step 20 won't fit** |
| Cron triggers, 5 per account | 2 (steps 16 and 17) | 3, with staging's cron off | Need 2: fits exactly. With staging's cron on, it wouldn't |
| Neon branches, 10 in `learn-mcp-4` | 3 | 5, with staging and CI | 5 left; at 3 per step they need 6 |
| D1 databases, 10 per account | 3 | 4 | Need 2: fits |

- **Staging's cron is off** to stay inside the cron limit. The sweep is covered by the tests, and can be run by hand with `wrangler dev`.
- **Step 20's Hyperdrive configs** need a decision when we get there: another free Cloudflare account, or removing an old step's configs once it is graded.
