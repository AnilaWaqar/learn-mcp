# Architecture rules

When a coding agent writes most of the code, nobody reads every line. So the shape of this server is governed by a few rules about its boundaries (book lesson 15.10). Each rule below names the files it allows, and `scripts/check-architecture.sh` checks every rule a text search can check. CI runs it on every push.

The learner decided each rule on 2026-12-09 (step 17, prompt 6). All of them matched the code on that day: none needed a change to pass.

**Changing a rule.** These rules are the learner's. An agent may propose a change to a rule, but a rule and the code it governs are never changed in the same commit: change the rule first, on its own, with the reason, then the code.

## The rules

### A1. Only the tenant module opens a transaction and sets the tenant

- Only `src/tenant-db.ts` may open a database transaction (`.begin(`).
- Only `src/tenant-db.ts` may set the tenant (`set_config('app.tenant_id', …)`).

**Why:** row-level security only works if every query runs inside a transaction that set the company first, with `set_config(..., true)` so it can't follow a pooled connection into another request (book chapter 19). One place doing it means one place to get right. Everything else gets a `TenantRunner` (`inTenant`) or calls `forTenant`.

**Allowed today:** the audit queue consumer (`src/audit.ts`) makes its own connection with `connect()`, because it writes for many companies in one batch, but it still runs each company's write through `forTenant`.

### A2. Only the tenant helpers build KV keys and Durable Object names

- A key that starts with `org:` may be written only in `src/tenant.ts` (`tenantKey`, `tenantObjectName`). Other files build keys by calling those helpers (`settingsKey` and `playbookKey` do).
- A Durable Object may be looked up by name (`getByName`, `idFromName`, `idFromString`) only in `src/user-state.ts`, and only with `tenantObjectName(...)`.

**Why:** every key and object name must start with the company from the verified token. A key built by hand somewhere else is how one company's cache or draft ends up shared with another.

### A3. Secrets are read in one place each

- `env.BETTER_AUTH_SECRET` only in `src/auth.ts`.
- `env.CONFIRM_STATE_KEY` only in `src/server.ts` (which passes it to the confirmation codec for this request).
- `env.STRIPE_SECRET_KEY` and `env.STRIPE_WEBHOOK_SECRET` only in `src/stripe.ts`, and `env.BILLING_LINK_KEY` only in `src/billing-link.ts` (step 20: proposed on 2026-12-11 for the new billing secrets, for the learner to approve; commit this rule on its own, before the billing code).
- The Worker (`src/`) never reads `ANTHROPIC_API_KEY`, `EVAL_*`, `DATABASE_URL*` or `APP_ROLE_PASSWORD`. Those are for `scripts/` (evals, migrations, seeding) only. The Worker reaches Neon only through Hyperdrive.

**Why:** a secret read in many places is a secret that can be logged or passed on in many places.

**Allowed:** tool files may import `env` for a binding that is not a secret (`draft-tools.ts` and `sales-tools.ts` use `env.EVENTS`).

### A4. Imports and inputs

- **A4a. Tools never touch the database driver.** `src/*-tools.ts` never import `postgres` or `./db`. They reach the database only through the `TenantRunner` they are given and the query modules (`sales.ts`, `reports.ts`…), which take a `Tx`.
- **A4b. Only `src/db.ts` imports the driver as code.** Anywhere else in `src/`, `postgres` may be imported only with `import type`.
- **A4c. Folders stay apart.** `widgets/` never imports `src/`, and `src/` never imports `widgets/`, `scripts/`, `test/` or `tests/`. Widgets talk to the server only through the host (`callServerTool`), and the Worker never ships test or script code.
- **A4d. No company or user in a tool's input.** No input schema in `src/*-tools.ts` has an `orgId`, `org_id`, `organizationId`, `organization_id`, `userId` or `user_id` field. The company and user come only from the verified token.

## How the check works

```bash
npm run check:architecture   # or: bash scripts/check-architecture.sh
```

It searches the source with `grep` for each rule. When it finds the thing outside the files the rule allows, it prints the rule, the file and the line, and exits with 1. It also exits with 1, not 0, if a folder or file it needs is missing or a search itself fails, so a broken check can't look like a pass. Comment lines (starting with `//` or `*`) are skipped.

What a text search **cannot** catch is listed at the top of the script, for example a rule broken through a renamed variable, a dynamic import, a key or secret name built from pieces, or a tool schema defined in another file. Those still need review and the tests (the cross-tenant suite in `tests/tenancy/`).
