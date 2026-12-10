# Release checklist

Copy the checklist into the release's notes and tick it as you go. `DEPLOYMENT.md` explains the environments and the pipeline; `OBSERVABILITY.md` explains the logs and traces.

## Versioning

The version is in `package.json` and in `src/server.ts` (what the server tells clients). Change both together.

| Change | Example | Number |
| --- | --- | --- |
| **Breaks** a client or a saved prompt | A tool is removed or renamed, or an input becomes required | 2.0.0 |
| **Adds** something | A new tool, widget or optional input | 1.1.0 |
| **Fixes** something | A bug, or a clearer tool description | 1.0.1 |

Cloudflare gives every upload its own version ID as well. The number is for people; the ID is what you roll back to.

## Before the release

- [ ] The version is raised in both places, and `CHANGELOG.md` says what changed in users' words
- [ ] Migrations only **add**. The version now running must work with the new schema, or a rollback breaks it
- [ ] No Durable Object class is added, renamed or removed. If one is, release that alone: Cloudflare blocks a rollback across it
- [ ] The pipeline is green on staging: smoke test, cross-tenant suite, evals
- [ ] A changed tool or widget was tried by hand in Claude and ChatGPT (its rows in `TEST-PLAN.md`)
- [ ] The current production version ID is written down. **This is the rollback target:**

```powershell
npx wrangler deployments status --env production
```

## Release

**Small change: everyone at once.** Approve `production` on the pipeline's run on GitHub. It migrates, deploys to 100% and runs the smoke test.

**Risky change: 10% first.** The pipeline doesn't do this, so it is done by hand. Leave its approval waiting, and work from the exact commit that passed on staging, with no local changes.

1. Migrate, with `npm run auth:migrate:production` and `npm run db:migrate:production`.
2. Build and upload. Nobody gets this version yet:

```powershell
npm run build:widgets
```

```powershell
npx wrangler versions upload --env production --tag 1.1.0 --message "commit <sha>"
```

3. Give it 10% of requests:

```powershell
npx wrangler versions deploy <old-id>@90 <new-id>@10 --env production
```

4. Watch for 30 minutes (below). With little traffic, 10% may be no requests at all, so make some yourself.
5. Raise it with `npx wrangler versions deploy <new-id>@100 --env production`, or roll back.
6. Reject the waiting approval on GitHub, so it doesn't deploy the same code again.

During the split, one person's requests can reach both versions. That is safe here because the server keeps no session in memory, but both versions must accept each other's data. Each Durable Object stays on one version until the next deployment.

## After the release: what to watch

Look at once, after 30 minutes, and the next day. Cloudflare dashboard, **Workers & Pages**, `learn-mcp-step-18`.

| Where | Look for | Roll back if |
| --- | --- | --- |
| Smoke test | All lines `ok` | It fails twice. Read the error first: a 503 at sign-in is the known CPU limit, not the release (`TEST-PLAN.md`, problem 1) |
| Metrics | Errors, split by version | The new version has clearly more errors than the old one |
| Logs: `outcome = "exception"` | No lines. Each one is a bug | Any from a tool that worked before |
| Logs: `outcome = "error"` | `errorType` of `database`, `queue`, `workflow`, `state` or `search` | They keep coming. `refused`, `not_found` and `forbidden` are usually normal |
| Logs: `exceededCpu`, and 503 answers | Sign-in and tool calls over the CPU limit | They appear on `/mcp`, or more often than before |
| Traces | `db.transaction`, and the whole request, against the last release | A common tool takes twice as long |
| Queues | Backlog, and the dead-letter queues | A backlog that keeps growing |
| Workflows | Report runs that failed | New runs fail |

`$workers.scriptVersion.id` in a log line says which version answered.

**Any sign that one company saw another's data: roll back at once,** then investigate.

## Rollback

Roll back first and find the cause afterwards.

```powershell
npx wrangler rollback <old-id> --env production --message "why"
```

- [ ] `npx wrangler deployments status --env production` shows the old ID at 100%
- [ ] The smoke test passes
- [ ] The errors that caused the rollback have stopped
- [ ] `CHANGELOG.md` says the release was rolled back, and why
- [ ] The bad commit is reverted or fixed on `main`. Otherwise the next release brings the bug back
- [ ] If tools or widgets changed, use **Refresh tools** in ChatGPT, which keeps its own copy

**What a rollback doesn't do** ([Cloudflare: rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)):

- It changes code and settings, not data. Migrations, orders and queued messages stay as they are.
- It is blocked across a Durable Object class change, or if the old version needs a queue or KV namespace that was deleted.
- It reaches only the 100 most recent versions.
- The docs don't say whether an old version brings back old **secrets**. After changing a secret, check sign-in and one confirmation right after any rollback.

## Practice rollback

Done on **staging** on 2026-12-10, so no customer could be affected.

| Time (UTC) | What | Version at 100% | Smoke test |
| --- | --- | --- | --- |
| 05:44 | Before | `27c68484` | 5 of 5 |
| 05:44:51 | `wrangler rollback`, 9.5 seconds in all | `777b547a` | 5 of 5 |
| 05:45:40 | `wrangler versions deploy 27c68484…@100`, to return | `27c68484` | 5 of 5 |

The smoke test signs in, reads orders through Hyperdrive and checks that a second company sees none of them.

**What it didn't test:** both versions were healthy and used the same database schema and secrets. So it shows that the commands work and how long they take, not a rollback across a migration or a changed secret.
