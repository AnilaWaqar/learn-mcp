// All reads and writes of notes go through this file, so the tools never
// touch KV keys directly. From step 4 every key starts with the company and
// the user, so each user's notes sit under their own prefix:
//   org:<orgId>:user:<userId>:note:<noteId>
// Listing reads only that prefix, so one user can never see another's notes.

export const CATEGORIES = ["work", "personal", "ideas", "todo"] as const;
export type Category = (typeof CATEGORIES)[number];

// IDs look like note_0mwx0srqv9380: "note_", 9 characters of time, 4 random.
// The time part makes KV's key order (and so list_notes) oldest first.
export const NOTE_ID_PATTERN = /^note_[0-9a-z]{13}$/;

export interface Note {
  id: string;
  title: string;
  body: string;
  category: Category;
  createdAt: string; // ISO 8601
}

// A short summary for lists. It is stored as KV metadata (max 1,024 bytes),
// so list_notes can return titles without reading every note.
export interface NoteSummary {
  id: string;
  title: string;
  category: Category;
  createdAt: string;
}

// Whose notes these are. Both IDs come from the verified access token (see
// identity.ts), never from a tool argument.
export interface NoteOwner {
  orgId: string;
  userId: string;
}

// The one place that builds note keys. Company first, so all of a company's
// data shares a prefix (later steps rely on that); then the user.
export function notePrefix(owner: NoteOwner): string {
  return `org:${owner.orgId}:user:${owner.userId}:note:`;
}

function keyFor(owner: NoteOwner, id: string): string {
  return `${notePrefix(owner)}${id}`;
}

function newNoteId(now: Date): string {
  const time = now.getTime().toString(36).padStart(9, "0");
  const random = crypto.randomUUID().replaceAll("-", "").slice(0, 4);
  return `note_${time}${random}`;
}

export async function createNote(
  kv: KVNamespace,
  owner: NoteOwner,
  input: { title: string; body: string; category: Category },
): Promise<Note> {
  const now = new Date();
  const note: Note = { id: newNoteId(now), ...input, createdAt: now.toISOString() };
  const summary: NoteSummary = {
    id: note.id,
    title: note.title,
    category: note.category,
    createdAt: note.createdAt,
  };
  await kv.put(keyFor(owner, note.id), JSON.stringify(note), { metadata: summary });
  return note;
}

export async function getNote(kv: KVNamespace, owner: NoteOwner, id: string): Promise<Note | null> {
  return kv.get<Note>(keyFor(owner, id), "json");
}

export async function listNotes(
  kv: KVNamespace,
  owner: NoteOwner,
  options: { limit: number; cursor?: string; category?: Category },
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const page = await kv.list<NoteSummary>({
    prefix: notePrefix(owner),
    limit: options.limit,
    cursor: options.cursor,
  });

  let notes = page.keys.flatMap((key) => (key.metadata ? [key.metadata] : []));
  // KV can't filter by metadata, so the category filter applies within this page.
  if (options.category) notes = notes.filter((note) => note.category === options.category);

  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}

// Returns false if there was no such note, so the tool can say so.
export async function deleteNote(kv: KVNamespace, owner: NoteOwner, id: string): Promise<boolean> {
  const existing = await kv.get(keyFor(owner, id));
  if (existing === null) return false;
  await kv.delete(keyFor(owner, id));
  return true;
}
