# Step 01 notes: running, testing and deploying

**Live server:** https://learn-mcp-step-01.anilawaqar101.workers.dev/mcp

A minimal remote MCP server on Cloudflare Workers. It serves Streamable HTTP at `/mcp` with two read-only tools, `greet` and `get_time`, and no auth.

## How it fits together

| File | Runs | What it does |
| --- | --- | --- |
| `src/index.ts` | Once, when the Worker starts | Creates the handler with `createMcpHandler(createServer, { route: "/mcp" })` and exports `{ fetch }` |
| `src/server.ts` | On every request | `createServer()` builds a new `McpServer` and registers the tools |
| `src/tools.ts` | On every request | Defines `greet` and `get_time`: Zod schemas, output schemas, annotations |
| `wrangler.jsonc` | Build and deploy | Worker name `learn-mcp-step-01`, entry point, `nodejs_compat` |
| `test/*.test.ts` | `npm test` | Tests inside the Workers runtime (`@cloudflare/vitest-plugin`) |

Nothing about a request is kept in module scope. The handler holds no request data, and each request gets its own server, so any copy of the Worker can answer any request.

## Run it locally

```powershell
npm.cmd install
npm.cmd run dev
```

The server listens on `http://localhost:8787/mcp`. (On Windows, use `npm.cmd` and `npx.cmd` if PowerShell blocks `npm.ps1`.)

Inspect it in a second terminal:

```powershell
npx.cmd @modelcontextprotocol/inspector
```

Choose **Streamable HTTP**, enter `http://localhost:8787/mcp`, click **Connect**, then **Tools → List Tools**.

Or from the command line:

```powershell
npx.cmd @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --transport http --method tools/list
npx.cmd @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --transport http --method tools/call --tool-name greet --tool-arg name=Ada
```

With `curl`, a 2026-07-28 request needs the `Mcp-Method` header to match the body's method, and the protocol version in `params._meta`.

## Test it

```powershell
npm.cmd test
npm.cmd run typecheck
```

- `test/stateless.test.ts`: `tools/list` returns exactly two tools, and 20 concurrent `greet` calls each get their own name back.
- `test/factory.test.ts`: the server factory runs once per request (20 calls, 20 different server objects). This is the test that fails if someone shares one `McpServer` at module level. The other test passes either way, because `greet` keeps no state of its own.

## Deploy it

```powershell
npx.cmd wrangler login
npm.cmd run deploy
```

The MCP URL is `https://learn-mcp-step-01.<your-subdomain>.workers.dev/mcp`.

## Connect a client

- **claude.ai / Claude Desktop:** Settings → Connectors → Add custom connector, paste the MCP URL.
- **ChatGPT:** Settings → Apps & Connectors → Advanced settings → Developer mode, then create a connector with the MCP URL and no authentication.

Test prompt: *"Use the greet tool to say hello to Anila."*

## Problems I hit, and the fixes

- **`npm.ps1 cannot be loaded`:** PowerShell's execution policy. Use `npm.cmd` / `npx.cmd`.
- **`wrangler login` CSRF error or timeout:** sign in to the Cloudflare dashboard first, then run `wrangler login` again and use the newest link.
- **`You need to register a workers.dev subdomain`:** register one under Workers & Pages in the dashboard, on the same account `wrangler whoami` shows. It can take a few minutes to take effect.
- **Tests: `requires compatibility date … newest supported is …`:** `@cloudflare/vitest-pool-workers` was renamed to `@cloudflare/vitest-plugin`; the old package bundles an outdated runtime.
- **Tests: `403 Missing Host header`:** a `Request` built in a test has no `Host` header. The handler requires one (DNS rebinding protection), so the tests send `Host: localhost`.

## Fixed later (2026-12-05): the nodejs_compat flag

- **What was wrong:** this step's `wrangler.jsonc` had `"compatibility_flags": ["nodejs_compat"]`. That isn't needed: from 2026-08-04 on, Node.js compatibility is on by default, and this step's `compatibility_date` is 2026-11-01. The bootcamp's stack rule says to add no `nodejs_compat` flag.
- **What changed:** I removed the flag, regenerated `worker-configuration.d.ts` with `wrangler types`, and ran the typecheck and the tests again: all pass. (Steps 2 and 5 each had one run where the first test timed out at 5 s while the runtime started; a second run passed in full.) Then I redeployed the Worker from the first Cloudflare account (`anilawaqar101`), where this step lives: version `c34f869f`, and the live `/mcp` answered `tools/list` again (steps 1 to 3 list their tools; steps 4 and 5 answer 401 without a token, as they should).
- **The tag:** `step-01-done` still points to the original submission. This fix is in a later commit on `main`. I didn't move the tag, so the history stays as it was graded.
