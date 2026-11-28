import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { toolError, withDatabase } from "./errors";
import type { TenantContext } from "./tenant";
import { MEMBER_LIST_LIMIT, listMembers } from "./membership";

// Tools about the caller's company. Every caller can see them in tools/list,
// so the model can tell a member why a request isn't allowed, but only an
// admin can use list_company_members. The role comes from D1 on this request.
export function registerCompanyTools(server: McpServer, db: D1Database, tenant: TenantContext): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in your company with their name, email, role (admin or member) and when " +
        `they joined, oldest first, up to ${MEMBER_LIST_LIMIT}. Only company admins can use this tool; ` +
        "for anyone else it returns a permission error, so don't retry it.",
      inputSchema: z.strictObject({}),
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
      if (tenant.role !== "admin") {
        return toolError(
          "Forbidden (403): only company admins can list members, and you're a member. " +
            "Ask an admin of your company if you need the member list. Retrying won't help.",
        );
      }
      return withDatabase("list_company_members", "Try again in a moment.", async () => {
        const members = await listMembers(db, tenant.orgId);
        // The join date goes in the text too: the model may see only the text.
        const lines = members.map(
          (member) => `- ${member.name} <${member.email}> (${member.role}), joined ${member.joinedAt.slice(0, 10)}`,
        );
        return {
          content: [{ type: "text" as const, text: `${members.length} member(s):\n${lines.join("\n")}` }],
          structuredContent: { members },
        };
      });
    },
  );
}
