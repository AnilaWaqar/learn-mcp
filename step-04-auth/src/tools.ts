import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { notFound, toolError, withStorage } from "./errors";
import type { Caller } from "./identity";
import { MEMBER_LIST_LIMIT, listMembers } from "./membership";
import {
  CATEGORIES,
  NOTE_ID_PATTERN,
  createNote,
  deleteNote,
  getNote,
  listNotes,
  type NoteOwner,
} from "./notes-store";

// Tool names, descriptions and schemas are prompts: the model reads them to
// decide when to call a tool and what to send. Keep them clear and specific.
// The custom messages below are what the model sees when an input is invalid,
// so each one says how to fix the call.

const noteId = z
  .string({ error: "Pass the note's ID as a string, e.g. 'note_0mwx0srqv9380'." })
  .regex(NOTE_ID_PATTERN, "A note ID looks like note_0mwx0srqv9380. Use list_notes to find it.")
  .describe("The note's ID, e.g. 'note_0mwx0srqv9380', as returned by list_notes or create_note.");

const category = z.enum(CATEGORIES, {
  error: `Category must be one of: ${CATEGORIES.join(", ")}.`,
});

const noteSummary = z.object({
  id: z.string(),
  title: z.string(),
  category,
  createdAt: z.string().describe("When the note was created, ISO 8601."),
});

const fullNote = noteSummary.extend({ body: z.string() });

// Called after a note is created or deleted, so clients listening for changes
// know to fetch the resource list again. See src/index.ts for where it goes.
export type NotesChanged = () => void;

// The notes tools. `owner` is the verified caller's company and user, so every
// call reads and writes only that user's notes. No tool takes a user or
// company ID as input.
export function registerTools(
  server: McpServer,
  kv: KVNamespace,
  owner: NoteOwner,
  onNotesChanged: NotesChanged,
): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List your saved notes, oldest first, with each note's ID, title, category and creation time " +
        "(not the note text). Use this to find a note's ID or to show what notes exist. " +
        "To read one note in full, use get_note. Returns at most `limit` notes; if nextCursor is " +
        "not null, call again with that cursor for the next page.",
      inputSchema: z.object({
        limit: z
          .number({ error: "limit must be a whole number from 1 to 50." })
          .int("limit must be a whole number from 1 to 50.")
          .min(1, "limit must be at least 1.")
          .max(50, "limit can be at most 50. Use nextCursor to page through more notes.")
          .default(20)
          .describe("How many notes to return, 1 to 50. Defaults to 20."),
        cursor: z
          .string()
          .max(1024, "That isn't a cursor from list_notes. Leave cursor out to start from the first note.")
          .optional()
          .describe("The nextCursor from a previous list_notes call, to get the next page."),
        category: category
          .optional()
          .describe("Only return notes in this category. Filtering applies page by page."),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummary),
        nextCursor: z.string().nullable().describe("Pass to list_notes to get more, or null."),
      }),
      annotations: {
        title: "List notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor, category }) =>
      withStorage(
        "list_notes",
        cursor
          ? "The cursor may have expired: call list_notes without a cursor to start again."
          : "Try again in a moment.",
        async () => {
          const result = await listNotes(kv, owner, { limit, cursor, category });
          const lines = result.notes.map((note) => `- ${note.id}: ${note.title} (${note.category})`);

          let text: string;
          if (result.notes.length > 0) {
            text = `${result.notes.length} note(s):\n${lines.join("\n")}`;
          } else if (result.nextCursor) {
            // The category filter can empty a page while later pages still have matches.
            text = category ? `No ${category} notes on this page.` : "No notes on this page.";
          } else if (cursor) {
            // Don't make an unknown or stale cursor look like an empty notebook.
            text =
              "No more notes after this cursor. If you expected more, call list_notes without a cursor to start again.";
          } else {
            text = category ? `No notes in the ${category} category.` : "No notes yet. Use create_note to add one.";
          }
          if (result.nextCursor) text += "\nMore notes exist: call list_notes again with nextCursor.";

          return {
            content: [{ type: "text" as const, text }],
            structuredContent: result,
          };
        },
      ),
  );

  server.registerTool(
    "get_note",
    {
      title: "Read a note",
      description:
        "Read one note in full, including its text, by its ID. " +
        "If you don't know the ID, use list_notes first.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: fullNote,
      annotations: {
        title: "Read a note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) =>
      withStorage("get_note", "Try again in a moment.", async () => {
        const note = await getNote(kv, owner, id);
        if (!note) return notFound(id);
        return {
          content: [{ type: "text" as const, text: `${note.title} (${note.category})\n\n${note.body}` }],
          structuredContent: { ...note },
        };
      }),
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new note with a title, text and category, and return its new ID. " +
        "Each call creates a separate note, so call it once per note the user asks for. " +
        "Notes can't be edited yet: to change one, create a new note and delete the old one.",
      inputSchema: z.object({
        title: z
          .string({ error: "Give the note a title (text, up to 120 characters)." })
          .trim()
          .min(1, "The title can't be empty. Give the note a short title.")
          .max(120, "The title can be at most 120 characters. Shorten it and put the details in body.")
          .describe("A short title, up to 120 characters, e.g. 'Call the dentist'."),
        body: z
          .string({ error: "Give the note's text in body (up to 10,000 characters)." })
          .trim()
          .min(1, "The note's body can't be empty.")
          .max(10_000, "The body can be at most 10,000 characters. Split it into more than one note.")
          .describe("The note's text, up to 10,000 characters."),
        category: category
          .default("personal")
          .describe("Where the note belongs: work, personal, ideas or todo. Defaults to personal."),
      }),
      outputSchema: fullNote,
      annotations: {
        title: "Create a note",
        readOnlyHint: false,
        destructiveHint: false,
        // Not idempotent: calling twice makes two notes.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, body, category }) =>
      withStorage(
        "create_note",
        // Retrying blindly could save the note twice, so check first.
        "The note may not have been saved: use list_notes to check before trying again.",
        async () => {
          const note = await createNote(kv, owner, { title, body, category });
          // A new note means a new note:// resource.
          onNotesChanged();
          return {
            content: [{ type: "text" as const, text: `Created note ${note.id}: ${note.title}` }],
            structuredContent: { ...note },
          };
        },
      ),
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one note by its ID. This can't be undone. " +
        "If you don't know the ID, use list_notes first.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ id: z.string(), deleted: z.literal(true) }),
      annotations: {
        title: "Delete a note",
        readOnlyHint: false,
        destructiveHint: true,
        // Deleting the same note twice leaves the same result: it's gone.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) =>
      withStorage("delete_note", "Use get_note to check whether the note still exists.", async () => {
        const deleted = await deleteNote(kv, owner, id);
        // Nothing was deleted, so the list didn't change: don't notify.
        if (!deleted) return notFound(id);
        onNotesChanged();
        return {
          content: [{ type: "text" as const, text: `Deleted note ${id}.` }],
          structuredContent: { id, deleted: true as const },
        };
      }),
  );
}

// Tools about the caller's company. Every caller can see them in tools/list,
// so the model can tell a member why a request isn't allowed, but only an
// admin can use list_company_members. The role comes from D1 on this request.
export function registerCompanyTools(server: McpServer, db: D1Database, caller: Caller): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in your company with their name, email, role (admin or member) and when " +
        `they joined, oldest first, up to ${MEMBER_LIST_LIMIT}. Only company admins can use this tool; ` +
        "for anyone else it returns a permission error, so don't retry it.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            name: z.string(),
            email: z.string(),
            role: z.enum(["admin", "member"]),
            joinedAt: z.string().describe("When they joined the company, ISO 8601."),
          }),
        ),
      }),
      annotations: {
        title: "List company members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      // The permission check: a clear, final "403" the model can explain.
      // It's a tool error (isError), not a protocol error, so the model reads it.
      if (caller.role !== "admin") {
        return toolError(
          "Forbidden (403): only company admins can list members, and you're a member. " +
            "Ask an admin of your company if you need the member list. Retrying won't help.",
        );
      }
      return withStorage("list_company_members", "Try again in a moment.", async () => {
        const members = await listMembers(db, caller.orgId);
        const lines = members.map((member) => `- ${member.name} <${member.email}> (${member.role})`);
        return {
          content: [{ type: "text" as const, text: `${members.length} member(s):\n${lines.join("\n")}` }],
          structuredContent: { members },
        };
      });
    },
  );
}
