# Bad tool vs good tool: `save` vs `create_note`

Both tools save a note to the same KV store. The only difference is design. [`src/bad-tools.ts`](src/bad-tools.ts) holds the bad one, which is never registered on the real server. [`src/tools.ts`](src/tools.ts) holds the good one. [`test/bad-tool.test.ts`](test/bad-tool.test.ts) serves the bad one on a throwaway server, to show what a model actually gets back from it.

## What the model sees

The model never reads code. Before choosing a tool, it gets only the `tools/list` entry. Here are the two entries, as the server sends them (output schemas left out):

**Bad:**

```json
{
  "name": "save",
  "inputSchema": {
    "type": "object",
    "properties": { "t": { "type": "string" }, "b": {}, "c": { "type": "string" } },
    "required": ["t", "b"]
  }
}
```

**Good:**

```json
{
  "name": "create_note",
  "title": "Create a note",
  "description": "Save a new note with a title, text and category, and return its new ID. Each call creates a separate note, so call it once per note the user asks for. Notes can't be edited yet: to change one, create a new note and delete the old one.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "title": { "type": "string", "minLength": 1, "maxLength": 120, "description": "A short title, up to 120 characters, e.g. 'Call the dentist'." },
      "body": { "type": "string", "minLength": 1, "maxLength": 10000, "description": "The note's text, up to 10,000 characters." },
      "category": { "type": "string", "enum": ["work", "personal", "ideas", "todo"], "default": "personal", "description": "Where the note belongs: work, personal, ideas or todo. Defaults to personal." }
    },
    "required": ["title", "body"]
  },
  "annotations": { "title": "Create a note", "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
}
```

## Side by side

| | Bad `save` | Good `create_note` | Why it matters |
| --- | --- | --- | --- |
| **Name** | `save` | `create_note` | "save" could mean a file, a setting or a draft. The model may call it for any of those, or skip it when the user says "make a note". A verb plus a noun says exactly what it does. |
| **Description** | None | What it does, what it returns, and how to handle edits | Without one, the model guesses from the name alone. Mentioning "one call per note" stops one note being made from three requests, and three from one. |
| **Field names** | `t`, `b`, `c` | `title`, `body`, `category` | The model has to guess that `t` is the title and `b` the text. It will sometimes swap them. |
| **Limits** | None | Required fields, 120 and 10,000 character limits | A 50,000-word "title" is accepted and breaks every list. Limits make a bad call fail early, with a message. |
| **Choices** | `c` is any string | An enum of four values, with a default | The model can't know that only work, personal, ideas and todo are allowed. It tries "shopping", and the call fails. |
| **Result** | `"ok"` | `Created note note_0mwx0srqv9380: Call the dentist`, plus `structuredContent` with the full note | After "ok" the model doesn't know the new ID. It can't read, link or delete the note without first calling a list tool. |
| **Errors** | Throws `bad c` | "Category must be one of: work, personal, ideas, todo." | "bad c" gives the model nothing to fix. The good message names the allowed values, so the next call works. |
| **Annotations** | None | Not read-only, not destructive, not idempotent | Without hints, Claude and ChatGPT have to assume the tool might destroy data. They ask the user every time, and auto-retry may make duplicates. |

## Why the good version gets called correctly more often

1. **Choosing the tool.** A model decides from the name and description alone. "create_note: Save a new note…" matches what users say. Plain "save" matches too many things, and nothing in it rules anything out.
2. **Filling in the arguments.** Named, described fields with an enum and limits leave nothing to guess. Every guess the bad schema forces (which field is which, which categories exist, how long things can be) is a chance to get it wrong.
3. **Recovering from mistakes.** When a call does fail, the good tool's error says exactly what to change. The bad tool's `bad c` usually makes the model retry the same way or give up.
4. **Taking the next step.** Returning the new ID lets the model say "Saved as note_…" and act on that note straight away. With "ok", it needs an extra `list_notes` call, which costs time and tokens and may pick the wrong note.
5. **Asking only when needed.** Accurate annotations let hosts skip confirmations for safe reads and save them for real risks such as `delete_note`. With none, every call is treated as dangerous and users learn to click through.

What to check for every tool: a clear name, a description that says when to use it, described fields with tight limits, results that include IDs, errors that say how to fix the call, and honest annotations.
