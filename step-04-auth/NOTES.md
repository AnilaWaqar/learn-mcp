# Step 04 notes: sign-in with Better Auth and D1

**Live server:** https://learn-mcp-step-04.anilawaqar101.workers.dev/mcp

The notes server from step 03, now behind OAuth sign-in. When you add it as a connector, Claude or ChatGPT sends you to a sign-in page, you sign in (or create an account) with your email and password, and you allow the app to use your notes. From then on every request carries a token that says who you are and which company you're in. Each user sees only their own notes, and an admin-only `list_company_members` tool shows a role check at work.

## How it fits together

One Worker does three jobs:

| Path | What answers it |
| --- | --- |
| `/mcp` | The notes server, behind `requireMcpAuth`. No valid token: 401 with a pointer to the discovery document |
| `/api/auth/*` | Better Auth: sign-up, sign-in, and the OAuth endpoints (`/oauth2/authorize`, `/oauth2/token`, `/oauth2/register`, `/oauth2/consent`) |
| `/.well-known/*` | The discovery documents clients read after their first 401 |
| `/sign-in`, `/consent` | The two pages a person sees while connecting (plus their script, `/auth-pages.js`) |

| File | What it does |
| --- | --- |
| `src/index.ts` | Routes requests; checks the token on `/mcp`, works out who is calling, and hands that to the MCP handler as `authInfo` |
| `src/auth-options.ts` | The Better Auth settings and plugins: email and password, `jwt()`, `organization()`, `mcp()` and `cimd()`. No Workers-only imports, so the schema generator can load it |
| `src/auth.ts` | Creates Better Auth for one request, with D1 and the secret. Hooks: a new user gets a personal company; a new session starts in the user's company |
| `src/cimd-fetch.ts` | How the auth server fetches a client's metadata document (HTTPS only, no redirects, timeout, size limit) |
| `src/identity.ts` | Turns the verified token into a `Caller` (user, company, role, app) and refuses a user who left the company |
| `src/membership.ts` | The D1 queries: a user's role in a company, their first company, and the member list |
| `src/pages.ts` | The sign-in and consent pages |
| `src/notes-store.ts` | Keys are now `org:<orgId>:user:<userId>:note:<noteId>`, built in one place |
| `src/tools.ts`, `src/resources.ts` | The notes tools and `note://` resources, bound to the caller's own notes; the new `list_company_members` tool |
| `migrations/0001_better_auth.sql` | Better Auth's tables for D1 |
| `migrations/0002_rate_limit.sql` | The rate-limit counters table, added by the security review |
| `scripts/auth-schema.ts` | Lets `npm run auth:schema` write the full schema to `scripts/schema.generated.sql`, to compare with `migrations/` when a plugin adds tables |

## What happens when you connect

1. Claude or ChatGPT calls `/mcp` without a token and gets **401** with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
2. It reads that document, which names our auth server (`<origin>/api/auth`), then reads the auth server's own metadata at `/.well-known/oauth-authorization-server/api/auth`.
3. It identifies itself: with a **Client ID Metadata Document** if it supports one (its `client_id` is a URL to its own description, which we fetch), or else by **registering** at `/api/auth/oauth2/register` (Dynamic Client Registration).
4. It opens `/api/auth/oauth2/authorize` in your browser with PKCE and `resource=<origin>/mcp`. With no session, Better Auth sends you to `/sign-in`, carrying the request in a signed query.
5. You sign in or create an account. A new account gets a personal company with you as its **admin**. Then `/consent` asks whether to allow the app.
6. Better Auth sends the browser back to the app with a code, and the app swaps it for an **access token**: a JWT whose audience is `<origin>/mcp`, with your user ID in `sub` and your company in `org_id`.
7. Every `/mcp` request now carries `Authorization: Bearer <token>`.

## Where identity comes from

- `requireMcpAuth` checks the token's **signature, issuer, expiry and audience**. A token issued for another server fails the audience check, even if it's signed correctly.
- The **user** comes from `sub` and the **company** from `org_id`, fixed when you connected. No tool takes a user or company ID as input.
- The **role** is looked up in D1's `member` table on **every request**. Demote someone and their very next call is refused; remove them and every request gets 403, even though their token is still valid.
- The caller reaches the tools through the MCP SDK's `authInfo` (`mcpHandler.fetch(request, { authInfo })`), and the server factory builds the server for that caller. No global state, so two users on the same Worker copy never mix.

## Choices I made

- **`mcp()`, not `oauthProvider()`.** Better Auth's MCP plugin is the OAuth provider set up for MCP. It binds tokens to the `/mcp` resource and serves the protected-resource metadata. Its docs say not to add `oauthProvider()` as well.
- **Better Auth is created per request.** D1 is a binding on `env`, and Workers don't let one request use I/O objects made by another. The MCP handler is still created once, at module level.
- **D1 directly.** Better Auth 1.7 recognizes a D1 binding passed as `database`, so no extra adapter (such as `kysely-d1`) is needed.
- **CIMD first, DCR as the fallback.** The 2026-07-28 spec prefers CIMD and deprecates DCR, but still allows it, and some clients only do DCR. Both are advertised in the metadata.
- **Fetching CIMD documents safely.** Better Auth asks the app for a fetch that refuses private addresses, resolves DNS once and never follows redirects. On Workers, `fetch()` runs on Cloudflare's network, which can't reach your private network or localhost; `cimd-fetch.ts` adds HTTPS only, no redirects, a 5-second timeout and a 64 KB cap.
- **Two roles: admin and member.** `organization({ creatorRole: "admin" })`, so whoever creates a company is its admin (Better Auth's default would be "owner").
- **Passwords of at least 10 characters, and no email verification yet.** No email provider is set up. A real client project would add email verification before going live.
- **The company goes into the token through the consent.** `postLogin.consentReferenceId` picks the company, and `customAccessTokenClaims` copies it into `org_id`. One gotcha: Better Auth creates a new account's first session *before* the hook that creates its personal company, so that session has no active company. `consentReferenceId` falls back to looking the company up in D1.

## Which registration Claude and ChatGPT use

The server advertises both: `client_id_metadata_document_supported: true` and a `registration_endpoint`. Per the bundled `build-mcp-server` skill, clients try a pre-registered ID first, then CIMD when the server advertises it, then DCR. To see what each app actually did after you connect it, check the client IDs stored in D1:

```powershell
npx wrangler d1 execute AUTH_DB --remote --command "SELECT clientId, name FROM oauthClient"
```

A `clientId` that is an `https://` URL means the app used CIMD; a random string means it registered with DCR.

What I saw after connecting both apps to the deployed server (26 November 2026):

| App | `clientId` | Method |
| --- | --- | --- |
| Claude | `https://claude.ai/oauth/mcp-oauth-client-metadata` | CIMD |
| ChatGPT | `https://chatgpt.com/oauth/client.json` | CIMD |

Both apps used CIMD, so neither one registered through DCR. Claude's "Add custom connector" dialog detected this by itself: it pre-selected "Use Claude's published identity (CIMD)" and "Sign in now". The DCR endpoint stays as the fallback the spec allows, for clients that don't support CIMD yet.

## Set up and deploy

Run these from `step-04-auth/`. They create resources in your own Cloudflare account.

```powershell
npm.cmd install
```

```powershell
npx wrangler kv namespace create learn-mcp-step-04-notes
```

(Step 03's namespace is already titled `NOTES`, so this one needs its own title. The binding in `wrangler.jsonc` is still `NOTES`.)

```powershell
npx wrangler d1 create learn-mcp-step-04-auth
```

Paste the two IDs these print into `wrangler.jsonc` (the KV `id` and the D1 `database_id`), replacing the ones there, which belong to my account. Then:

```powershell
npm.cmd run db:migrate:remote
```

```powershell
npx wrangler secret put BETTER_AUTH_SECRET
```

(Paste a long random value. Make one with `node -e "console.log(crypto.randomBytes(32).toString('base64url'))"`.)

```powershell
npm.cmd run deploy
```

The connector URL is `https://learn-mcp-step-04.<your-subdomain>.workers.dev/mcp`.

## Run and test locally

Copy `.dev.vars.example` to `.dev.vars` and put a random secret in it. Then:

```powershell
npm.cmd run db:migrate:local
```

```powershell
npm.cmd run dev
```

```powershell
npm.cmd test
```

```powershell
npm.cmd run typecheck
```

`npm.cmd test` runs 52 tests in the Workers runtime, each signed in through the real OAuth flow (`test/auth.ts`: register the app, authorize with PKCE, sign up, consent, swap the code for a token). The new ones:

- `oauth.test.ts`: the 401 and its `WWW-Authenticate` header; both discovery documents (including CIMD support and the DCR endpoint); the full flow, with the token's audience, issuer and `org_id`; and a token whose claims were edited is refused
- `security.test.ts`: the checks from the security review below
- `isolation.test.ts`: Bob can't read, list, attach or delete Alice's note; two users in the same company are kept apart; an admin can list members; a member gets a clear 403 from `list_company_members`, and a demotion counts on the very next call; a removed member is locked out even with a valid token

I also ran the sign-in and consent pages in a browser against `wrangler dev`: authorize, then the sign-in page, then creating an account, then the consent page (showing the app's name), then the redirect back to the app.

## Security review

I reviewed the auth setup for token validation, redirect URIs, secret handling and CORS, plus brute-force protection. I read the library code for each default the server relies on.

### Fixed

| Issue | Why it mattered | Fix | Test |
| --- | --- | --- | --- |
| **No rate limiting in production** | Better Auth turns rate limiting on only when `NODE_ENV` is `production`, and Workers never set it. Password guessing and sign-up spam were unlimited. Its default storage (memory) is per Worker copy too, so it wouldn't have held across copies anyway. | `rateLimit: { enabled: true, storage: "database" }`. Counts live in D1 (migration `0002`), keyed by the `cf-connecting-ip` header Cloudflare sets. Sign-in and sign-up allow 3 tries per 10 seconds per IP (per /64 for IPv6); other auth endpoints, including client registration, allow 100. | The 4th wrong password within 10 seconds gets 429; another IP isn't affected |
| **A missing secret fell back to a public one** | For the same `NODE_ENV` reason, Better Auth's "you're using the default secret" check never fires on Workers. Deployed without `BETTER_AUTH_SECRET`, it would sign cookies and OAuth queries, and encrypt the token-signing key, with a secret printed in its source code. | `createAuth` refuses to run unless the secret is at least 32 characters. Sign-in and `/mcp` fail with a clear log message instead of running insecurely. | A missing or short secret throws |
| **The consent page trusted the app's own name** | Anyone can register an app (DCR) and call it "Claude". The page showed that name and a random ID, which a user can't check. | The page now also says which site the browser goes back to: the redirect URI's host. Better Auth signed that URI and checked it against the app's registration, so it can't be faked. | The consent page has the redirect-host element |

### Checked and fine

- **Token validation.** `requireMcpAuth` checks the signature against our own key set (read in-process, no HTTP fetch), the issuer, the expiry, the audience (it must include our exact `/mcp` URL) and the presence of `azp`. Opaque tokens are refused. Only the `Authorization: Bearer` header is accepted, never a query string. Tests: a token whose claims were edited, a JWT signed with someone else's key, and a non-Bearer header all get 401.
- **Redirect URIs.** Better Auth's defaults are strict: exact match against the URIs the app registered, `http:` only on loopback addresses, and no URIs with credentials. PKCE is required. We don't loosen any of this (`allowInsecureRedirectUri` is not set).
- **CORS on `/mcp`.** The MCP handler answers with `Access-Control-Allow-Origin: *`. That's acceptable here because `/mcp` authenticates only with a Bearer token, never a cookie: a malicious page can't make a browser send your token. Browser-based MCP clients (such as the MCP Inspector) need it. The handler also rejects unexpected `Host` and `Origin` headers on `workers.dev`.
- **CORS and CSRF on `/api/auth`.** Better Auth sends no CORS headers, and it refuses cookie-carrying POSTs whose `Origin` isn't ours, so another site can't sign you in or approve consent in your name.
- **The pages.** A strict content security policy (scripts only from our origin, no inline scripts, `frame-ancestors 'none'` against clickjacking), `no-store` caching, and every value from the URL put on the page with `textContent`.
- **Secrets in the repo.** Only `.dev.vars.example` with a placeholder is committed; `.dev.vars` is gitignored. The tests use their own test-only secret.
- **Fetching CIMD documents.** HTTPS only, no redirects, 5-second timeout and 64 KB cap, on Cloudflare's network, which can't reach private addresses.
- **The issuer comes from the request's origin.** Cloudflare only routes requests for your own hostnames to the Worker, so a caller can't choose another origin. A second hostname (say, a custom domain) would get its own issuer, and its tokens wouldn't work on the other hostname: that fails closed.

### Left as known limits for this step

- **Accounts can be discovered.** Signing up with an email that's already registered says so, which tells an attacker the address has an account. Hiding it needs email verification (a sent link), which needs an email provider. Rate limiting slows down anyone trying many addresses.
- **No email verification or password reset.** Same reason: no email provider yet. Add both before a real client goes live.
- **Anyone can create an account.** That's intended for a notes app, but a client's server would usually restrict sign-up (an invite, an allowed email domain, or SSO, the optional step 9 prompt).

## Things I learned

- **The first session has no company.** Better Auth creates the session during sign-up before `user.create.after` runs, so a hook that sets the active company on the session finds nothing yet. The consent step looks the company up itself.
- **The token's audience can be a list.** When the app asks for `openid`, the token is also issued for Better Auth's userinfo endpoint, so `aud` holds both URLs. `requireMcpAuth` only needs ours to be in it.
- **Security defaults can depend on `NODE_ENV`.** Better Auth's rate limiting and its default-secret check both key off `NODE_ENV === "production"`, which Workers don't set. Read how a library decides it's "in production" before trusting its production defaults.
- **IPv6 rate limits work per /64.** Better Auth groups IPv6 callers by their first 64 bits, because one home or server usually holds a whole /64. Random test addresses that differed only in the last 64 bits all shared one bucket.
- **Resetting modules for a mock.** By the time the factory test runs, the Worker's modules are already loaded with the real `server.ts`, so a top-level `vi.mock` doesn't reach them. The test calls `vi.resetModules()` and imports a fresh copy.

## Fixed later (2026-12-05): the nodejs_compat flag

- **What was wrong:** this step's `wrangler.jsonc` had `"compatibility_flags": ["nodejs_compat"]`. That isn't needed: from 2026-08-04 on, Node.js compatibility is on by default, and this step's `compatibility_date` is 2026-11-01. The bootcamp's stack rule says to add no `nodejs_compat` flag.
- **What changed:** I removed the flag, regenerated `worker-configuration.d.ts` with `wrangler types`, and ran the typecheck and the tests again: all pass. (Steps 2 and 5 each had one run where the first test timed out at 5 s while the runtime started; a second run passed in full.) Then I redeployed the Worker from the first Cloudflare account (`anilawaqar101`), where this step lives: version `567d7027`, and the live `/mcp` answered `tools/list` again (steps 1 to 3 list their tools; steps 4 and 5 answer 401 without a token, as they should).
- **The tag:** `step-04-done` still points to the original submission. This fix is in a later commit on `main`. I didn't move the tag, so the history stays as it was graded.
