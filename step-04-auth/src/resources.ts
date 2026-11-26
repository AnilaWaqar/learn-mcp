import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
  type McpServer,
} from "@modelcontextprotocol/server";
import { NOTE_ID_PATTERN, getNote, listNotes, type Note, type NoteOwner } from "./notes-store";

// Resources are read-only data at a URI. Unlike tools, the model doesn't call
// them: the app lists them, and the user (or the app) picks one to attach to
// the conversation. Each note is one resource, at note://<note id>.
// From step 4 the list and every read are limited to the caller's own notes:
// a note:// URI for someone else's note is simply not found.

export const NOTE_URI_TEMPLATE = "note://{id}";

export function noteUri(id: string): string {
  return `note://${id}`;
}

// The SDK's built-in resources/list doesn't page (it ignores cursors), so we
// cap the list at one KV page. The notes tools still page through everything.
export const RESOURCE_LIST_LIMIT = 100;

// What the user attaches: the note's text, with its title and category on top
// so the note still makes sense once it's pasted into a conversation.
function noteAsMarkdown(note: Note): string {
  return `# ${note.title}\n\nCategory: ${note.category} · Created: ${note.createdAt}\n\n${note.body}`;
}

// A storage failure becomes a generic internal error. The real error goes to
// the Worker's logs, never to the client.
function storageError(operation: string, error: unknown): ProtocolError {
  console.error(`${operation}: storage error`, error);
  return new ProtocolError(
    ProtocolErrorCode.InternalError,
    "The notes store couldn't be read right now. Try again in a moment.",
  );
}

export function registerResources(server: McpServer, kv: KVNamespace, owner: NoteOwner): void {
  server.registerResource(
    "note",
    new ResourceTemplate(NOTE_URI_TEMPLATE, {
      // Lets resources/list show every note, not just the template.
      list: async () => {
        try {
          const { notes } = await listNotes(kv, owner, { limit: RESOURCE_LIST_LIMIT });
          return {
            resources: notes.map((note) => ({
              uri: noteUri(note.id),
              name: note.id,
              title: note.title,
              description: `A ${note.category} note.`,
              mimeType: "text/markdown",
              annotations: { lastModified: note.createdAt },
            })),
          };
        } catch (error) {
          throw storageError("resources/list", error);
        }
      },
    }),
    {
      title: "Note",
      description:
        `One saved note, as Markdown: its title, category, creation time and text. ` +
        `The list shows the first ${RESOURCE_LIST_LIMIT} notes; use the list_notes tool to find more.`,
      mimeType: "text/markdown",
    },
    async (uri, { id }) => {
      // A template variable can be a list in RFC 6570; a note ID never is.
      const noteId = Array.isArray(id) ? id[0] : id;
      // Check the shape before touching KV, so a made-up URI can't reach the store.
      if (!noteId || !NOTE_ID_PATTERN.test(noteId)) throw new ResourceNotFoundError(uri.href);

      let note: Note | null;
      try {
        note = await getNote(kv, owner, noteId);
      } catch (error) {
        throw storageError("resources/read", error);
      }
      // The spec says: a missing resource is error -32602, never an empty result.
      if (!note) throw new ResourceNotFoundError(uri.href);

      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: noteAsMarkdown(note) }],
      };
    },
  );
}
