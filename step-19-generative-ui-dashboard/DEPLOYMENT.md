# Deployment: dev and production

Step 18 built three environments and a release pipeline. Step 19 keeps two, because the account's free plan has room for only one more deployed server.

| | Dev | Production |
| --- | --- | --- |
| Runs on | `wrangler dev` on your computer, never deployed | Worker `learn-mcp-step-19` |
| Wrangler config | Top level | `env.production` |
| D1 (sign-in) | Simulated locally | `learn-mcp-step-19-auth` |
| KV (settings cache) | Simulated locally | `learn-mcp-step-19-cache` |
| Neon branch, with `neondb` and `tenant_dedicated_1` | `step-19-dev` | `step-19` |
| Hyperdrive | None: direct local connection | `learn-mcp-step-19`, `-dedicated-1` |
| Queues | Simulated locally | 6, `learn-mcp-step-19-*` |
| Workflow | Simulated locally | `learn-mcp-step-19-generate-sales-report` |
| Hourly cron (event sweep) | Off | On |
| Data | Demo and test companies | Demo companies |

## No staging (decided 2026-12-10)

Staging needs 2 Hyperdrive configs, and so does production, but the free plan had only 2 left. The learner chose production only. **The cost:** a mistake the tests miss shows up on the live server first. The server holds only demo data, and a bad release can be rolled back.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Runs dev locally |
| `npm test` | All tests, with the cross-tenant suite, on `step-19-dev` |
| `npm run deploy:check` | Dry run: prints production's bindings and uploads nothing |
| `npm run auth:migrate:production` | D1 migrations |
| `npm run db:migrate:production` | Neon migrations, both databases |
| `npm run deploy` | Deploys production (it names `--env production`) |
| `npm run smoke` | Checks the deployed server |

A bare `wrangler deploy` uses the top level, which has no real resource IDs, so it fails instead of reaching anyone's data.

## Before every deploy

1. `npm run typecheck`, `npm run check:architecture` and `npm test` pass locally. **CI doesn't replace this:** `.github/workflows/step-19-ci.yml` has no database, so it skips most of the cross-tenant suite.
2. Migrations only add, so the previous version still works after a rollback.
3. Write down the version now live (`npx wrangler deployments status --env production`). Roll back with `npx wrangler rollback <id> --env production`.

Step 18's `RELEASE.md` has the full release checklist and what to watch afterwards.
