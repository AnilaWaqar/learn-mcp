import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { toolError, withDatabase } from "./errors";
import {
  MEMBER_LIST_LIMIT,
  countAdmins,
  findMemberByEmail,
  findUserIdByEmail,
  listMembers,
  listMyCompanies,
  type Role,
} from "./membership";
import { SettingsRejected, getSettings, updateSettings, type CompanySettings } from "./settings";
import type { TenantContext } from "./tenant";
import type { TenantRunner } from "./tenant-db";

// Tools about the caller's company: who's in it, its settings, and which
// companies the caller belongs to. Every caller sees all of them in
// tools/list, so the model can explain why a request isn't allowed, but only
// admins can change anything. The role is read from the database on every
// request (src/tenant.ts), so a demoted admin is refused on their next call.

// What these tools need, passed in by server.ts. Member changes go through
// Better Auth (its organization plugin), which owns the member table.
export interface CompanyToolDeps {
  db: D1Database; // sign-in data: users, companies, members
  kv: KVNamespace; // the settings cache
  inTenant: TenantRunner; // the company's own business database
  members: {
    add(userId: string, orgId: string, role: Role): Promise<void>;
    remove(memberId: string): Promise<void>;
  };
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export function forbidden(action: string): ReturnType<typeof toolError> {
  return toolError(
    `Forbidden (403): only company admins can ${action}, and you're a member. ` +
      "Ask an admin of your company to do it. Retrying won't help.",
  );
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function describeSettings(settings: CompanySettings): string {
  return (
    `Currency: ${settings.currency}. Fiscal year starts in ${MONTHS[settings.fiscalYearStartMonth - 1]} ` +
    `(month ${settings.fiscalYearStartMonth}). A large sale is an order of ${settings.salesThreshold} ` +
    `${settings.currency} or more. Last changed ${settings.updatedAt}.`
  );
}

const settingsShape = z.object({
  currency: z.string(),
  fiscalYearStartMonth: z.number().int(),
  salesThreshold: z.number(),
  updatedAt: z.string().describe("When the settings last changed, ISO 8601."),
});

const email = (what: string) =>
  z
    .email({ error: `${what} must be an email address, e.g. omar@example.com.` })
    .max(254, `${what} can be at most 254 characters.`);

export function registerCompanyTools(server: McpServer, deps: CompanyToolDeps, tenant: TenantContext): void {
  const { db, kv, inTenant, members } = deps;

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
      annotations: { title: "List company members", ...READ_ONLY },
    },
    async () => {
      // The permission check: a clear, final "403" the model can explain.
      // It's a tool error (isError), not a protocol error, so the model reads it.
      if (tenant.role !== "admin") return forbidden("list members");
      return withDatabase("list_company_members", "Try again in a moment.", async () => {
        const list = await listMembers(db, tenant.orgId);
        // The join date goes in the text too: the model may see only the text.
        const lines = list.map(
          (member) => `- ${member.name} <${member.email}> (${member.role}), joined ${member.joinedAt.slice(0, 10)}`,
        );
        return {
          content: [{ type: "text" as const, text: `${list.length} member(s):\n${lines.join("\n")}` }],
          structuredContent: { members: list },
        };
      });
    },
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies you belong to, your role in each, and which one this connection is working in. " +
        "A connection works in exactly one company, chosen when you connected. No tool switches it: to work " +
        "in another company, disconnect and reconnect this server and choose that company on the sign-in page.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.enum(["admin", "member"]), current: z.boolean() })),
      }),
      annotations: { title: "List my companies", ...READ_ONLY },
    },
    async () =>
      withDatabase("list_my_companies", "Try again in a moment.", async () => {
        // Company IDs stay on the server: no tool accepts one, so there's no
        // reason to show the model any.
        const companies = (await listMyCompanies(db, tenant.userId)).map((company) => ({
          name: company.name,
          role: company.role,
          current: company.orgId === tenant.orgId,
        }));
        const lines = companies.map(
          (company) => `- ${company.name} (${company.role})${company.current ? " <- this connection" : ""}`,
        );
        const hint =
          companies.length > 1
            ? "\nTo work in another of these, disconnect and reconnect this server and choose it on the sign-in page."
            : "";
        return {
          content: [{ type: "text" as const, text: `You belong to ${companies.length} company(ies):\n${lines.join("\n")}${hint}` }],
          structuredContent: { companies },
        };
      }),
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Get your company's settings: the currency its amounts are in, the month its fiscal year starts, and " +
        "the order value it counts as a large sale. Use them when you report sales: amounts are in this " +
        "currency, and 'this fiscal year' starts in this month.",
      inputSchema: z.strictObject({}),
      outputSchema: settingsShape,
      annotations: { title: "Get company settings", ...READ_ONLY },
    },
    async () =>
      withDatabase("get_company_settings", "Try again in a moment.", async () => {
        const { settings } = await getSettings(kv, inTenant, tenant);
        if (!settings) {
          // No shared default: one company's settings are never another's
          // (book lesson 19.11).
          return toolError(
            "Your company's settings haven't been set yet. An admin can set them with update_company_settings " +
              "(currency, fiscal_year_start_month and sales_threshold).",
          );
        }
        return { content: [{ type: "text" as const, text: describeSettings(settings) }], structuredContent: { ...settings } };
      }),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change your company's settings. Send only what should change; the rest stays as it is (the first " +
        "time, all three are needed). Only company admins can use this tool; for anyone else it returns a " +
        "permission error, so don't retry it. Confirm the new values with the user before calling it.",
      inputSchema: z
        .strictObject({
          currency: z
            .string()
            .regex(/^[A-Z]{3}$/, "currency must be a three-letter ISO 4217 code in capitals, e.g. USD, PKR or EUR.")
            .optional()
            .describe("The currency the company's amounts are in, as an ISO 4217 code, e.g. USD."),
          fiscal_year_start_month: z
            .number()
            .int("fiscal_year_start_month must be a whole number from 1 to 12.")
            .min(1, "fiscal_year_start_month must be 1 (January) to 12 (December).")
            .max(12, "fiscal_year_start_month must be 1 (January) to 12 (December).")
            .optional()
            .describe("The month the fiscal year starts: 1 = January, 7 = July."),
          sales_threshold: z
            .number()
            .min(0, "sales_threshold can't be negative.")
            .max(1_000_000_000, "sales_threshold can be at most 1,000,000,000.")
            .optional()
            .describe("An order at or above this value, in the company's currency, counts as a large sale."),
        })
        .refine((input) => Object.values(input).some((value) => value !== undefined), {
          error: "Send at least one of currency, fiscal_year_start_month or sales_threshold.",
        }),
      outputSchema: settingsShape,
      annotations: {
        title: "Update company settings",
        readOnlyHint: false,
        // It replaces values, but setting them back undoes it; nothing is deleted.
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ currency, fiscal_year_start_month, sales_threshold }) => {
      if (tenant.role !== "admin") return forbidden("change company settings");
      try {
        const settings = await updateSettings(kv, inTenant, tenant, {
          currency,
          fiscalYearStartMonth: fiscal_year_start_month,
          salesThreshold: sales_threshold,
        });
        return {
          content: [{ type: "text" as const, text: `Saved. ${describeSettings(settings)}` }],
          structuredContent: { ...settings },
        };
      } catch (error) {
        if (error instanceof SettingsRejected) return toolError(error.message);
        // Anything else: log the safe fields, tell the model nothing changed.
        return withDatabase("update_company_settings", "Nothing was changed. Try again in a moment.", async () => {
          throw error;
        });
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Add a member to the company",
      description:
        "Add someone to your company, as a member or an admin, by their email. They need an account on this " +
        "server already (connecting once creates one); if they don't have one, the tool says so. They can then " +
        "work in your company by reconnecting and choosing it. Only company admins can use this tool.",
      inputSchema: z.strictObject({
        email: email("email").describe("The email address of the person's account on this server."),
        role: z
          .enum(["member", "admin"], { error: "role must be member or admin." })
          .default("member")
          .describe("member (the default) can use the data tools; admin can also manage members and settings."),
      }),
      outputSchema: z.object({ email: z.string(), role: z.enum(["admin", "member"]) }),
      annotations: {
        title: "Add a member to the company",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email: who, role }) => {
      if (tenant.role !== "admin") return forbidden("add members");
      return withDatabase("invite_member", "Nobody was added. Try again in a moment.", async () => {
        if (await findMemberByEmail(db, tenant.orgId, who)) {
          return toolError(`${who} is already in your company. Nothing was changed.`);
        }
        const userId = await findUserIdByEmail(db, who);
        if (!userId) {
          return toolError(
            `Nobody has an account with ${who} yet. Ask them to connect this server once (that creates their ` +
              "account), then add them again. Check the spelling too.",
          );
        }
        await members.add(userId, tenant.orgId, role);
        return {
          content: [
            {
              type: "text" as const,
              text: `Added ${who} to your company as ${role === "admin" ? "an admin" : "a member"}. They can work in it by reconnecting this server and choosing it.`,
            },
          ],
          structuredContent: { email: who, role },
        };
      });
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member from the company",
      description:
        "Remove someone from your company by their email. They lose access on their very next request, even " +
        "with a token they already have. Their account and any other companies they belong to are kept. You " +
        "can't remove yourself or the last admin. Only company admins can use this tool. Confirm with the user " +
        "before calling it.",
      inputSchema: z.strictObject({
        email: email("email").describe("The email address of the member to remove."),
      }),
      outputSchema: z.object({ email: z.string() }),
      annotations: {
        title: "Remove a member from the company",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ email: who }) => {
      if (tenant.role !== "admin") return forbidden("remove members");
      return withDatabase("remove_member", "Nobody was removed. Try again in a moment.", async () => {
        const member = await findMemberByEmail(db, tenant.orgId, who);
        if (!member) return toolError(`${who} isn't in your company. Nothing was changed.`);
        if (member.userId === tenant.userId) {
          return toolError("You can't remove yourself. Ask another admin of your company to do it.");
        }
        if (member.role === "admin" && (await countAdmins(db, tenant.orgId)) <= 1) {
          return toolError(`${who} is the company's last admin. Make someone else an admin first.`);
        }
        await members.remove(member.memberId);
        return {
          content: [{ type: "text" as const, text: `Removed ${who} from your company. Their next request will be refused.` }],
          structuredContent: { email: who },
        };
      });
    },
  );
}
