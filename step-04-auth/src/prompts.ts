import { completable, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CATEGORIES } from "./notes-store";

// A prompt is a message template the USER picks, usually from a slash menu.
// It doesn't run anything: it only builds the message that starts the task.
// So it holds no note data, and it tells the model which tools and resources
// to use to do the work. (For reusable procedures, step 10's skills are now
// the usual choice; see NOTES.md.)

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description:
        "Summarize your saved notes, grouped by theme, optionally for one category " +
        `(${CATEGORIES.join(", ")}).`,
      argsSchema: z.object({
        // Prompt arguments always arrive as strings. completable() lets the
        // app suggest the four categories as the user types. It wraps the
        // enum itself, inside .optional(), which is where the SDK looks for it.
        category: completable(
          z.enum(CATEGORIES, { error: `Category must be one of: ${CATEGORIES.join(", ")}.` }),
          (value) => CATEGORIES.filter((category) => category.startsWith(value ?? "")),
        )
          .optional()
          .describe(`Only summarize notes in this category: ${CATEGORIES.join(", ")}. Leave empty for all notes.`),
      }),
    },
    ({ category }) => {
      const scope = category ? `my notes in the ${category} category` : "all my notes";
      const listCall = category ? `list_notes with category "${category}"` : "list_notes";
      return {
        description: `Summarize ${scope}`,
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                `Please summarize ${scope}.`,
                "",
                "How to do it:",
                `1. Call ${listCall} to find the notes. If nextCursor isn't null, call it again with that cursor until you have them all.`,
                "2. Read each note's text with get_note. If I attached any notes as note:// resources, use those instead of fetching them again.",
                "3. Write a short summary grouped by theme: a heading per theme, a bullet per note, and the note's ID in brackets, e.g. [note_0mwx0srqv9380].",
                "4. End with any to-dos or open questions you spotted.",
                "",
                category
                  ? `If there are no ${category} notes, say so in one line instead of a summary.`
                  : "If I have no notes yet, say so in one line instead of a summary.",
                "Only read notes: don't create or delete any.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );
}
