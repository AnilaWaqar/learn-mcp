// ⚠️ A deliberately BAD version of create_note, kept only for comparison.
// It is never registered on the server: nothing imports this file, so it is
// not in the deployed Worker. See tool-design-comparison.md for what's wrong.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createNote, type Category, type NoteOwner } from "./notes-store";

export function registerBadCreateNote(server: McpServer, kv: KVNamespace, owner: NoteOwner): void {
  server.registerTool(
    // Vague name: "save" what? It could be a note, a file or a setting.
    "save",
    {
      // No title, no description: the model has to guess from the name alone.
      inputSchema: z.object({
        // Cryptic field names, no limits, no descriptions.
        t: z.string(),
        // z.any() on purpose, to show a schema that lets anything through.
        b: z.any(),
        // A free string where only four values work, and nothing says which.
        c: z.string().optional(),
      }),
      // No outputSchema and no annotations: hosts must assume it might destroy data.
    },
    async ({ t, b, c }) => {
      // Bad input only fails here, deep inside, with an exception.
      if (c && !["work", "personal", "ideas", "todo"].includes(c)) throw new Error("bad c");
      await createNote(kv, owner, { title: t, body: String(b), category: (c ?? "personal") as Category });
      // A bare "ok": the model never learns the new note's ID.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
