# Step 02 notes: a notes server with well-designed tools

**Live server:** https://learn-mcp-step-02.anilawaqar101.workers.dev/mcp

The step 01 server, rebuilt as a notes server with four tools: `list_notes`, `get_note`, `create_note` and `delete_note`. The notes are stored in Workers KV, and the tools are designed for the model: clear descriptions, tight schemas, structured output, accurate annotations and recoverable errors.

## How it fits together

| File | What it does |
| --- | --- |
| `src/index.ts` | Creates the MCP handler once; serves `/mcp` (unchanged from step 01) |
| `src/server.ts` | `createServer()` builds a new `McpServer` per request and passes it `env.NOTES` |
| `src/tools.ts` | The four tools: descriptions, Zod schemas with fix-it error messages, output schemas, annotations |
| `src/notes-store.ts` | The only code that touches KV. Keys are `note:<id>`; each note's summary is stored as KV metadata |
| `src/errors.ts` | `toolError`, `notFound`, and `withStorage`, which logs storage failures and gives the model a safe next step |
| `src/bad-tools.ts` | A deliberately bad `save` tool, for comparison only. Never registered or deployed |
| `tool-design-comparison.md` | Bad `save` vs good `create_note`, using their real `tools/list` entries |

| Tool | Annotations | Returns |
| --- | --- | --- |
| `list_notes` | read-only | IDs, titles, categories (no text), plus `nextCursor` |
| `get_note` | read-only | The full note |
| `create_note` | write, not idempotent | The new note, including its ID |
| `delete_note` | write, **destructive** | `{ id, deleted: true }` |

Note IDs look like `note_0mwx0srqv9380`: the time in base 36 plus 4 random characters, so KV lists them oldest first.

## Why KV and not memory

Cloudflare runs many short-lived copies of the Worker. A note kept in a variable lives only in one copy and vanishes when that copy is recycled, and a shared variable can leak one user's data to another. KV is shared by every copy. It is eventually consistent: a change can take up to about a minute to reach other regions, which is fine for notes.

## KV setup

```powershell
npx.cmd wrangler kv namespace create NOTES
```

Paste the printed `id` into the `NOTES` entry in `wrangler.jsonc`, then run `npm.cmd run cf-typegen`. The id isn't a secret, but it belongs to one Cloudflare account: if you fork this, use your own. `wrangler dev` and the tests always use a local KV.

## Run, test, deploy

```powershell
npm.cmd install
npm.cmd run dev
npm.cmd test
npm.cmd run typecheck
npm.cmd run deploy
```

- Local: `http://localhost:8787/mcp`. Live: `https://learn-mcp-step-02.<your-subdomain>.workers.dev/mcp`.
- `npm.cmd test` runs 20 tests in the Workers runtime:
  - `stateless.test.ts`: the tool list, the create/read/list/delete round trip, 20 concurrent creates kept apart, the annotations, text alongside structured content, and the example ID being valid
  - `errors.test.ts`: each bad input explains how to fix it; storage failures are hidden and logged; a stale cursor doesn't look like an empty notebook
  - `factory.test.ts`: a new server for every request
  - `bad-tool.test.ts`: what the bad `save` tool actually returns

## Testing tool selection in Claude and ChatGPT

Run these in one chat, in order. All five picked the right tool in both Claude and ChatGPT.

1. "Make a note to call the dentist on Friday to book a check-up, and file it under todo." → `create_note`, category `todo`
2. "Also jot down two ideas for my blog: one about learning MCP, one about Cloudflare Workers." → `create_note` twice, category `ideas`
3. "What notes do I have in my ideas category?" → `list_notes`, category `ideas`
4. "What exactly did my dentist note say?" → `list_notes` then `get_note`
5. "I've booked the dentist, so get rid of that note." → `delete_note`, with a confirmation from the app

## Things I learned

- **The example in a description must be valid.** My first example ID had 12 characters where real IDs have 13. A model copying it would have been refused. A test now checks the example against the pattern.
- **Raw errors leak.** If a handler throws, the SDK passes the error text straight to the model. `withStorage` logs the real error and returns a next step instead.
- **"Empty" needs care.** KV can't filter by metadata, so the category filter works page by page. An empty page can still have more matches after it, and an unknown cursor shouldn't look like "no notes".
- **On Windows, `npx.cmd` splits arguments with spaces**, so the Inspector CLI can't send a title like "Buy milk". Use `curl` or the Inspector UI instead.

## Fixed later (2026-12-05): the nodejs_compat flag

- **What was wrong:** this step's `wrangler.jsonc` had `"compatibility_flags": ["nodejs_compat"]`. That isn't needed: from 2026-08-04 on, Node.js compatibility is on by default, and this step's `compatibility_date` is 2026-11-01. The bootcamp's stack rule says to add no `nodejs_compat` flag.
- **What changed:** I removed the flag, regenerated `worker-configuration.d.ts` with `wrangler types`, and ran the typecheck and the tests again: all pass. (Steps 2 and 5 each had one run where the first test timed out at 5 s while the runtime started; a second run passed in full.) Then I redeployed the Worker from the first Cloudflare account (`anilawaqar101`), where this step lives: version `7b4c999d`, and the live `/mcp` answered `tools/list` again (steps 1 to 3 list their tools; steps 4 and 5 answer 401 without a token, as they should).
- **The tag:** `step-02-done` still points to the original submission. This fix is in a later commit on `main`. I didn't move the tag, so the history stays as it was graded.
