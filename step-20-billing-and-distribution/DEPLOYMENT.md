# Deployment: dev and production

Step 18 built three environments and a release pipeline. Steps 19 and 20 keep two, because the account's free plan has no room for a staging server's Hyperdrive configs.

| | Dev | Production |
| --- | --- | --- |
| Runs on | `wrangler dev` on your computer, never deployed | Worker `learn-mcp-step-20` |
| Wrangler config | Top level | `env.production` |
| D1 (sign-in) | Simulated locally | `learn-mcp-step-20-auth` |
| KV (settings cache) | Simulated locally | `learn-mcp-step-20-cache` |
| Neon branch, with `neondb` and `tenant_dedicated_1` | `step-20-dev` | `step-20` |
| Hyperdrive | None: direct local connection | `learn-mcp-step-20`, `-dedicated-1` |
| Queues | Simulated locally | 6, `learn-mcp-step-20-*` |
| Workflow | Simulated locally | `learn-mcp-step-20-generate-sales-report` |
| Durable Objects | Simulated locally | `UserState` and, from step 20, `CompanyUsage` (migration `v2`) |
| Stripe (step 20) | Test mode; the tests stand in for Stripe's API | Test mode only: products and prices from `npm run stripe:setup`, the webhook endpoint from `npm run stripe:webhook` |
| Hourly cron (event sweep) | Off | On |
| Data | Demo and test companies | Demo companies |

## No staging (decided 2026-12-10)

Staging needs 2 Hyperdrive configs, and so does production, but the free plan had only 2 left. The learner chose production only. **The cost:** a mistake the tests miss shows up on the live server first. The server holds only demo data, and a bad release can be rolled back.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Runs dev locally |
| `npm test` | All tests, with the cross-tenant suite, on `step-20-dev` |
| `npm run deploy:check` | Dry run: prints production's bindings and uploads nothing |
| `npm run auth:migrate:production` | D1 migrations |
| `npm run db:migrate:production` | Neon migrations, both databases |
| `npm run deploy` | Deploys production (it names `--env production`) |
| `npm run smoke` | Checks the deployed server |
| `npm run stripe:setup` | Creates the Pro and Team test-mode prices once; put the printed IDs in `env.production.vars` |
| `npm run stripe:webhook -- https://learn-mcp-step-20.<you>.workers.dev .dev.vars.step-20` | Creates the test-mode webhook endpoint and saves its secret in `.dev.vars.step-20`, unprinted |
| `npm run secrets:put -- .dev.vars.step-20 production NAME ...` | Sends named secrets from that file to the Worker, unprinted |

A bare `wrangler deploy` uses the top level, which has no real resource IDs, so it fails instead of reaching anyone's data.

## Secrets in production (step 20)

`BETTER_AUTH_SECRET`, `CONFIRM_STATE_KEY`, `BILLING_LINK_KEY`, `STRIPE_SECRET_KEY` (test mode) and `STRIPE_WEBHOOK_SECRET`. All live in the git-ignored `.dev.vars.step-20` and reach the Worker only through `npm run secrets:put`. The Stripe key is pasted there by the learner, never by Claude.

## Before every deploy

1. `npm run typecheck`, `npm run check:architecture` and `npm test` pass locally. **CI doesn't replace this:** `.github/workflows/step-20-ci.yml` has no database, so it skips most of the cross-tenant suite.
2. Migrations only add, so the previous version still works after a rollback.
3. Write down the version now live (`npx wrangler deployments status --env production`). Roll back with `npx wrangler rollback <id> --env production`.

Step 18's `RELEASE.md` has the full release checklist and what to watch afterwards.
