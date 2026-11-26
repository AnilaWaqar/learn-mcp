import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Tool names, descriptions and schemas are prompts: the model reads them to
// decide when to call a tool and what to send. Keep them clear and specific.
export function registerTools(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a short, friendly greeting for one person by name. " +
        "Use this when the user asks you to greet or say hello to someone.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The person's name, as they would like to be addressed, e.g. 'Ada'."),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting text."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to your first remote MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time in a given time zone. " +
        "Use this when the user asks what time or date it is somewhere. " +
        "Pass an IANA time zone name such as 'Asia/Karachi' or 'America/New_York'; " +
        "if none is given, UTC is used.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("IANA time zone name, e.g. 'Europe/London'. Defaults to 'UTC'."),
      }),
      outputSchema: z.object({
        timezone: z.string().describe("The time zone used."),
        iso: z.string().describe("The current instant in ISO 8601, in UTC."),
        formatted: z.string().describe("The current date and time in that time zone, human readable."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        // Not idempotent in the result: the time changes between calls.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone = "UTC" }) => {
      let formatter: Intl.DateTimeFormat;
      try {
        formatter = new Intl.DateTimeFormat("en-GB", {
          timeZone: timezone,
          dateStyle: "full",
          timeStyle: "long",
        });
      } catch {
        // A clear, recoverable error lets the model fix the input and try again.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown time zone "${timezone}". Use an IANA name like "Asia/Karachi" or "UTC".`,
            },
          ],
        };
      }

      const now = new Date();
      const result = { timezone, iso: now.toISOString(), formatted: formatter.format(now) };
      return {
        content: [{ type: "text", text: `It is ${result.formatted} in ${timezone}.` }],
        structuredContent: result,
      };
    },
  );
}
