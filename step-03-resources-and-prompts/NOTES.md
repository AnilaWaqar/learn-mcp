# Step 03 notes: resources and prompts

**Live server:** https://learn-mcp-step-03.anilawaqar101.workers.dev/mcp

The step 02 notes server, now offering its notes all three MCP ways: as **tools** (the model calls them), as **resources** at `note://{id}` (the user or app attaches them) and through one **prompt**, `summarize_notes` (the user picks it).

## How it fits together

| File | What it does |
| --- | --- |
| `src/index.ts` | Creates the MCP handler once; passes the factory a notifier that sends `notifications/resources/list_changed` |
| `src/server.ts` | `createServer()` builds a new `McpServer` per request and registers tools, resources and the prompt |
| `src/tools.ts` | The four notes tools from step 02; `create_note` and `delete_note` now call the notifier |
| `src/resources.ts` | The `note://{id}` resource template: list (first 100 notes) and read (the note as Markdown) |
| `src/prompts.ts` | The `summarize_notes` prompt, with an optional `category` argument |
| `src/notes-store.ts`, `src/errors.ts` | Unchanged from step 02 |

| Primitive | Who picks it | In this server |
| --- | --- | --- |
| Tool | The model | `list_notes`, `get_note`, `create_note`, `delete_note` |
| Resource | The app or the user | Each note, at `note://note_0mwx0srqv9380` |
| Prompt | The user | `summarize_notes` |

## The summarize_notes prompt

- One optional argument, `category` (work, personal, ideas or todo). The step README says "tag", but these notes have a category and no tags, so the argument matches the data. A wrong category is refused with the list of allowed ones, and the app can autocomplete it (`completable()`).
- The prompt holds no note data and does nothing by itself. It builds one user message that tells the model to call `list_notes` (following `nextCursor`), read each note with `get_note` or from attached `note://` resources, and write a summary grouped by theme that cites each note's ID.

## Why MCP prompts are rarely used today

Prompts are still in the 2026-07-28 spec and aren't deprecated, but few servers ship them, and MCP's maintainers say they have mostly fallen out of use:

- **They depend on the app's UI.** A prompt only exists for the user if the app builds a picker for it (a slash menu or a "+" menu). Some apps do, some don't, and each shows them differently, so the same prompt is a one-click task in one app and invisible in another.
- **Only the user can start them.** The model can't pick a prompt when it sees the task coming up, so the know-how inside it is wasted unless the user remembers it exists and finds it.
- **They load everything at once.** Picking a prompt pastes its whole text into the conversation up front, whether or not every part is needed.
- **They're one-shot.** A prompt starts a task; it can't be consulted again halfway through, the way a reference can.

## How a skill served over MCP (step 10) differs

| | MCP prompt | Skill over MCP |
| --- | --- | --- |
| **Who picks it** | The user, from the app's menu | The model, when the task matches the skill's description (the user can still ask for it by name) |
| **When it loads** | All at once, the moment the user picks it | In stages: the model sees only a short name and description, and reads the full instructions (a `skill://` resource, with `resources/read`) only when it decides the skill is relevant |
| **What it's built on** | A separate primitive, with its own list and get calls | Resources, the same primitive as `note://` here and the `ui://` widgets in step 9 |
| **Across clients** | Needs a prompt picker in every app | Needs no picker: the model finds and loads the skill itself. Client support for the Skills extension is still rolling out (see step 10) |

So the rule for this course: a reusable *procedure* ("how to write a weekly sales summary") becomes a skill, and prompts stay small, for one-click starters the user picks on purpose, like `summarize_notes`.

## List-changed notifications

- `create_note` and a successful `delete_note` call `mcpHandler.notify.resourcesChanged()`. Reads and a failed delete don't, because the list didn't change.
- There are no sessions in the 2026-07-28 spec, so the server has no list of connected clients. A client only hears about changes while it holds an open `subscriptions/listen` request.
- The handler's event bus lives in one Worker copy's memory, so the notification only reaches listen streams opened on that same copy. A client whose stream is on another copy, or in another region, hears nothing.
- That's fine here: the notification is only a hint, clients can always list again, the list is never cached (`ttlMs: 0`), and the tool call works either way. Reaching every client needs one shared place that holds the streams, such as a Durable Object (step 11).

## Tool, resource or prompt? A review of every feature

The test I used for each feature: **who should decide when it's used, and does it change anything?** If the model should decide, it's a tool. If the user or app should decide and it only reads, it's a resource. If the user starts a whole task on purpose, it's a prompt. Anything that changes data must be a tool, because resources are read-only and prompts only build a message.

| Feature | Is | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model needs it mid-task to find IDs, with arguments it chooses (category, cursor, limit). `resources/list` can't do this job: it takes no filter, and the SDK's version doesn't page. |
| `get_note` | Tool | The model decides it needs a note's text, for example step 2 of `summarize_notes`. This overlaps with the `note://` resource on purpose (see below). |
| `create_note` | Tool | It writes to KV. Only tools may change anything. It's marked not read-only and not idempotent, so hosts know a retry makes a second note. |
| `delete_note` | Tool | It deletes data, so it's a tool marked destructive, which makes hosts ask the user before it runs. A destructive action should never be a resource or something a prompt does behind the user's back. |
| `note://{id}` | Resource template | A note is read-only reference data with a stable address. The user picks which note to attach, so the user stays in control of what the model sees. One template covers every note. |
| `summarize_notes` | Prompt | A task the user starts on purpose, with one choice to make (the category). It holds no data and does nothing itself: it tells the model which tools and resources to use. |
| List-changed notification | Neither (a notification) | Not a feature the model or user uses. It's a hint to the app that the resource list is out of date. |
| Category autocomplete | Neither (a completion) | A helper for the prompt's form, so the user picks a valid category without guessing. |

### Why `get_note` and the `note://` resource overlap

They return the same note, but different parties decide to use them. With only the resource, the model couldn't read a note by itself: in most apps a resource is attached by the user, and the model can't call `resources/read`. With only the tool, the user couldn't hand the model a note on purpose. Keeping both is the point of this step: the same data, reachable by whoever should decide.

### What should move, and what shouldn't

- **Move later: the summarizing procedure, to a skill (step 10).** The steps inside `summarize_notes` (list, page, read, group by theme, cite IDs) are reusable know-how. As a skill, the model would load them whenever a summary is needed, even when the user just asks "what's in my notes?" instead of picking the prompt. The prompt can then shrink to a one-line starter, or go.
- **Small improvement: link new notes as resources.** `create_note` could add a `resource_link` to `note://<id>` in its result, so apps that support links can show or attach the new note in one click. It isn't a move (the tool still creates the note), just a better result.
- **Keep: writes as tools.** Nothing that changes data should become a resource or a prompt.
- **Keep: `list_notes` as a tool, even though resources are listed too.** `resources/list` is for the app's attach picker. It's capped at 100 notes and can't filter, so it's no replacement for the tool.
- **Rejected: a `notes://categories` resource.** The four categories are fixed, and they're already in every schema's enum and in the prompt's autocomplete. A resource for them would add a call and teach nothing.
- **Rejected: a resource for "all notes" in one document.** It would grow without limit and fill the model's context. Paged tools and one resource per note keep each piece small.

## Run and test

```powershell
npm.cmd install
npm.cmd run dev
npm.cmd test
npm.cmd run typecheck
```

`npm.cmd test` runs 31 tests in the Workers runtime. The new ones:

- `resources.test.ts`: the `note://{id}` template; each note in `resources/list`; a note read as Markdown; `-32602` for an unknown or malformed ID; when the notifier is (and isn't) called; and a real `subscriptions/listen` stream receiving the acknowledgment and then `list_changed`
- `prompts.test.ts`: `summarize_notes` listed with an optional, described `category`; the message with and without a category; a bad category refused; categories autocompleted

### Live test run (2026-11-26)

All 6 live tests passed against the deployed server: pagination, category filter, read, create, delete and input validation. There were 8 notes before the run and 8 after.

**Known behaviour:** the Workers KV list is eventually consistent. A new note can take about 60 seconds to appear in `list_notes`, and a deleted note can keep appearing for about 60 seconds. `get_note` by ID is up to date at once.

## Testing in Claude and ChatGPT

Connected the live URL above as a custom connector, with the step 02 connector turned off so the two servers' identical tool names didn't mix.

| Client | Attach a note as a resource | Run `summarize_notes` |
| --- | --- | --- |
| claude.ai (Chat, not Code) | Works: **+** → the connector → a note | Works: **+** → the connector → `summarize_notes`, category `todo` |
| ChatGPT (custom MCP server) | Not offered: ChatGPT read the note with the `get_note` **tool** instead | Not offered |
| MCP Inspector | Works: `resources/read` of `note://note_0mwx1xwpb06bc` | Works: `completion/complete` for the category, then `prompts/get` |

**How I know ChatGPT only uses tools** (2026-11-30, `wrangler tail` while ChatGPT connected and read a note): it sent `server/discover`, `tools/list` and then `tools/call` for `get_note`. It never sent `resources/list`, `resources/read`, `prompts/list` or `prompts/get`, so it has no way to attach a resource or pick a prompt. The Inspector, connecting to the same URL, listed tools, prompts and resource templates straight away. So this is a ChatGPT limitation, not a server problem, and the checklist allows the MCP Inspector in its place.

Screenshots in this folder:

- `claude.png`: a note attached as a resource and read, then `summarize_notes` run for `todo`
- `chatgpt.png`: ChatGPT reading the same note (through the `get_note` tool)
- `inspector.png`: the note read as a resource, and `summarize_notes` with category `todo`, with the protocol messages (`resources/read`, `completion/complete`, `prompts/get`) on the right

## Things I learned

- **`resources/read` and `prompts/get` need an `Mcp-Name` header**, repeating the URI or prompt name, just as `tools/call` repeats the tool name.
- **The SDK's `resources/list` doesn't page.** It ignores cursors, so the resource list is capped at 100 notes and points to `list_notes` for the rest.
- **`completable()` goes inside `.optional()`.** The SDK unwraps the optional and looks for the completer on the inner schema; wrapped the other way round, `completion/complete` doesn't exist.
- **Test the stream on one handler.** Reading a listen stream through the test runner's `exports.default` fails with "Cannot perform I/O on behalf of a different request". A real `wrangler dev` with two `curl`s delivered the notification fine, so the test calls the Worker module directly instead.

## Fixed later (2026-12-05): the nodejs_compat flag

- **What was wrong:** this step's `wrangler.jsonc` had `"compatibility_flags": ["nodejs_compat"]`. That isn't needed: from 2026-08-04 on, Node.js compatibility is on by default, and this step's `compatibility_date` is 2026-11-01. The bootcamp's stack rule says to add no `nodejs_compat` flag.
- **What changed:** I removed the flag, regenerated `worker-configuration.d.ts` with `wrangler types`, and ran the typecheck and the tests again: all pass. (Steps 2 and 5 each had one run where the first test timed out at 5 s while the runtime started; a second run passed in full.) Then I redeployed the Worker from the first Cloudflare account (`anilawaqar101`), where this step lives: version `e9e16402`, and the live `/mcp` answered `tools/list` again (steps 1 to 3 list their tools; steps 4 and 5 answer 401 without a token, as they should).
- **The tag:** `step-03-done` still points to the original submission. This fix is in a later commit on `main`. I didn't move the tag, so the history stays as it was graded.
