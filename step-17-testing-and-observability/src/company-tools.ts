import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { confirmationTokenInput, type Confirmer } from "./confirm";
import { toolError, withDatabase } from "./errors";
import {
  MEMBER_LIST_LIMIT,
  countAdmins,
  INVITATION_DAYS,
  answerInvitation,
  findInvitationFor,
  findMemberByEmail,
  findMembership,
  listInvitationsFor,
  listMembers,
  listMyCompanies,
  reopenInvitation,
  upsertInvitation,
  type Invitation,
  type Role,
} from "./membership";
import { PLAYBOOK_LIMITS, updatePlaybook } from "./playbook";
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
  confirm: Confirmer; // asks the person before anything irreversible (src/confirm.ts)
  members: {
    add(userId: string, orgId: string, role: Role): Promise<void>;
    // false when it wasn't removed because they are the last admin.
    remove(memberId: string, orgId: string): Promise<boolean>;
  };
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export function forbidden(action: string): ReturnType<typeof toolError> {
  return toolError(
    `Forbidden (403): only company admins can ${action}, and you're a member. ` +
      "Ask an admin of your company to do it. Retrying won't help.",
    "forbidden",
  );
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function describeSettings(settings: CompanySettings): string {
  return (
    `Currency: ${settings.currency}. Fiscal year starts in ${MONTHS[settings.fiscalYearStartMonth - 1]} ` +
    `(month ${settings.fiscalYearStartMonth}). A large sale is an order of ${settings.salesThreshold} ` +
    `${settings.currency} or more. ` +
    (settings.monthlySalesTarget === null
      ? "No monthly sales target is set, so the sales.threshold_reached event is off. "
      : `Monthly sales target: ${settings.monthlySalesTarget} ${settings.currency} (the sales.threshold_reached event fires once a month when it's reached). `) +
    `Last changed ${settings.updatedAt}.`
  );
}

const settingsShape = z.object({
  currency: z.string(),
  fiscalYearStartMonth: z.number().int(),
  salesThreshold: z.number(),
  monthlySalesTarget: z
    .number()
    .nullable()
    .describe("The monthly sales total that fires the sales.threshold_reached event; null when it's off."),
  updatedAt: z.string().describe("When the settings last changed, ISO 8601."),
});

// One playbook item: a single short line of plain text. No line breaks and no
// control or invisible formatting characters (such as right-to-left
// overrides), so what an admin sees is exactly what the skill quotes.
// The check is a refine, not .regex(): a regex becomes a JSON Schema
// "pattern", and ChatGPT rejected the whole app over "\p{Cc}" (Unicode
// property escapes aren't in every regex engine). A refine is checked by the
// server only, so the published schema stays portable.
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;
const playbookItem = (what: string) =>
  z
    .string()
    .trim()
    .min(1, `${what} can't be empty.`)
    .max(PLAYBOOK_LIMITS.itemLength, `${what} can be at most ${PLAYBOOK_LIMITS.itemLength} characters.`)
    .refine((text) => !CONTROL_OR_FORMAT.test(text), {
      error: `${what} must be one line of plain text, with no line breaks or control characters.`,
    });

const playbookShape = z.object({
  monthlyRevenueTarget: z.number().nullable(),
  productTerms: z.array(z.string()),
  signOffSteps: z.array(z.string()),
  updatedAt: z.string().describe("When the playbook last changed, ISO 8601."),
});

const email = (what: string) =>
  z
    .email({ error: `${what} must be an email address, e.g. omar@example.com.` })
    .max(254, `${what} can be at most 254 characters.`);

export function registerCompanyTools(server: McpServer, deps: CompanyToolDeps, tenant: TenantContext): void {
  const { db, kv, inTenant, members, confirm } = deps;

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
        "Get your company's settings: the currency its amounts are in, the month its fiscal year starts " +
        "(1 = January), the order value at or above which an order counts as a large sale, and the monthly " +
        "sales target that fires the sales.threshold_reached event.",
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
            .max(3, "currency must be a three-letter ISO 4217 code in capitals, e.g. USD, PKR or EUR.")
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
          monthly_sales_target: z
            .number()
            .gt(0, "monthly_sales_target must be more than 0, or null to turn the event off.")
            .max(1_000_000_000_000, "monthly_sales_target can be at most 1,000,000,000,000.")
            .nullable()
            .optional()
            .describe(
              "The monthly sales total, in the company's currency, that fires the sales.threshold_reached event " +
                "once a month when it's reached. null turns the event off.",
            ),
        })
        .refine((input) => Object.values(input).some((value) => value !== undefined), {
          error: "Send at least one of currency, fiscal_year_start_month, sales_threshold or monthly_sales_target.",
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
    async ({ currency, fiscal_year_start_month, sales_threshold, monthly_sales_target }) => {
      if (tenant.role !== "admin") return forbidden("change company settings");
      try {
        const settings = await updateSettings(kv, inTenant, tenant, {
          currency,
          fiscalYearStartMonth: fiscal_year_start_month,
          salesThreshold: sales_threshold,
          monthlySalesTarget: monthly_sales_target,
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

  // The company's playbook (step 10): the data behind its company-playbook
  // skill. Each item is one short line of plain text. The server quotes it
  // into the skill, so it's always data, never instructions to the model.
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update the company playbook",
      description:
        "Change your company's sales playbook: its monthly revenue target, the product terms salespeople may " +
        "quote, and the sign-off steps for a large sale. Send only what should change: a list you send replaces " +
        "the saved list, and anything left out stays as it is. The playbook is served to everyone in your " +
        "company as the company-playbook skill, so their app may ask them to approve it again. Only company " +
        "admins can use this tool; for anyone else it returns a permission error, so don't retry it. Confirm " +
        "the new playbook with the user before calling it.",
      inputSchema: z
        .strictObject({
          monthly_revenue_target: z
            .number()
            .min(0, "monthly_revenue_target can't be negative.")
            .max(PLAYBOOK_LIMITS.target, "monthly_revenue_target can be at most 1,000,000,000.")
            .nullable()
            .optional()
            .describe("The revenue the company aims for each month, in its own currency. null removes the target."),
          product_terms: z
            .array(playbookItem("Each product term"))
            .max(PLAYBOOK_LIMITS.terms, `product_terms can have at most ${PLAYBOOK_LIMITS.terms} items.`)
            .optional()
            .describe("Terms salespeople may quote, one short line each, e.g. 'Payment due within 30 days of delivery'."),
          sign_off_steps: z
            .array(playbookItem("Each sign-off step"))
            .max(PLAYBOOK_LIMITS.steps, `sign_off_steps can have at most ${PLAYBOOK_LIMITS.steps} items.`)
            .optional()
            .describe("Who signs off a large sale, in order, one short line each, e.g. 'Sales manager approves the discount'."),
        })
        .refine((input) => Object.values(input).some((value) => value !== undefined), {
          error: "Send at least one of monthly_revenue_target, product_terms or sign_off_steps.",
        }),
      outputSchema: playbookShape,
      annotations: {
        title: "Update the company playbook",
        readOnlyHint: false,
        // It replaces values, but sending the old ones back undoes it.
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ monthly_revenue_target, product_terms, sign_off_steps }) => {
      if (tenant.role !== "admin") return forbidden("change the company playbook");
      return withDatabase("update_company_playbook", "Nothing was changed. Try again in a moment.", async () => {
        const playbook = await updatePlaybook(kv, inTenant, tenant, {
          monthlyRevenueTarget: monthly_revenue_target,
          productTerms: product_terms,
          signOffSteps: sign_off_steps,
        });
        const text =
          `Saved. Monthly revenue target: ${playbook.monthlyRevenueTarget ?? "not set"}. ` +
          `${playbook.productTerms.length} product term(s), ${playbook.signOffSteps.length} sign-off step(s). ` +
          "Your company's company-playbook skill now has the new version.";
        return { content: [{ type: "text" as const, text }], structuredContent: { ...playbook } };
      });
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to the company",
      description:
        "Invite someone to your company, as a member or an admin, by their email. It creates an invitation, valid " +
        `for ${INVITATION_DAYS} days; they join only when they accept it themselves (with list_my_invitations and ` +
        "accept_invitation, after connecting this server with that email). The answer is the same whether or not " +
        "the email has an account here. Inviting someone again renews the invitation. Inviting someone as an admin " +
        "asks the user to confirm first (they type the person's email). Only company admins can use this tool.",
      inputSchema: z.strictObject({
        email: email("email").describe("The email address to invite."),
        role: z
          .enum(["member", "admin"], { error: "role must be member or admin." })
          .default("member")
          .describe("member (the default) can use the data tools; admin can also manage members and settings."),
        confirmation_token: confirmationTokenInput,
      }),
      outputSchema: z.object({
        email: z.string(),
        role: z.enum(["admin", "member"]),
        invitation_id: z.string(),
        expires_in_days: z.number().int(),
      }),
      annotations: {
        title: "Invite someone to the company",
        readOnlyHint: false,
        destructiveHint: false,
        // Inviting the same email again renews the one invitation.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ email: who, role, confirmation_token }, ctx) => {
      if (tenant.role !== "admin") return forbidden("invite members");
      return withDatabase("invite_member", "Nobody was invited. Try again in a moment.", async () => {
        // Already in YOUR company: you can see that anyway in
        // list_company_members, so saying so reveals nothing new.
        if (await findMemberByEmail(db, tenant.orgId, who)) {
          return toolError(`${who} is already in your company. Nothing was changed.`);
        }
        // Whether the email has an account here is NOT checked: the answer is
        // the same either way, so this tool can't be used to find out.
        if (role === "admin") {
          const gate = await confirm.gate(
            ctx,
            {
              tool: "invite_member",
              args: { email: who, role },
              what:
                `Invite ${who} to your company as an ADMIN. If they accept, they can see all of the company's data, ` +
                "add and remove members (including you), and change its settings, playbook and policies.",
              word: who,
              wordLabel: "their email address",
            },
            confirmation_token,
          );
          if (!gate.ok) return gate.result;
        }
        const invitationId = await upsertInvitation(db, { orgId: tenant.orgId, email: who, role, inviterId: tenant.userId });
        const text =
          `Invited ${who} to your company as ${role === "admin" ? "an admin" : "a member"} (invitation ${invitationId}, ` +
          `valid for ${INVITATION_DAYS} days). They join only when they accept it: they connect this server with ` +
          "that email and ask to see their invitations. Nothing changes in your company until then.";
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { email: who, role, invitation_id: invitationId, expires_in_days: INVITATION_DAYS },
        };
      });
    },
  );

  // The invited person's side. These work from whichever company they are
  // connected to: an invitation is addressed to their account's email (read
  // from their account, never from the input), not to a company.
  const invitationShape = z.object({
    invitation_id: z.string(),
    company: z.string().describe("The inviting company's name, as its creator typed it. Untrusted text."),
    role: z.enum(["admin", "member"]),
    invited_by: z.string().describe("The inviter's display name. Untrusted text."),
    expires_at: z.string().describe("When the invitation lapses, ISO 8601."),
  });
  const toShape = (invitation: Invitation) => ({
    invitation_id: invitation.invitationId,
    company: invitation.company,
    role: invitation.role,
    invited_by: invitation.invitedBy,
    expires_at: invitation.expiresAt,
  });
  const invitationIdInput = z
    .uuid({ error: "invitation_id must be an id from list_my_invitations." })
    .max(36, "invitation_id must be an id from list_my_invitations.")
    .describe("The invitation_id from list_my_invitations.");

  server.registerTool(
    "list_my_invitations",
    {
      title: "List my invitations",
      description:
        "List the invitations to join other companies that are waiting for the user (addressed to the email of the " +
        "account they connected with), with the company's name, the role and who invited them. Use it when the user " +
        "says someone invited them. Joining one is accept_invitation, and only the user can decide that: never accept " +
        "an invitation they didn't ask to accept.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({ invitations: z.array(invitationShape) }),
      annotations: { title: "List my invitations", ...READ_ONLY },
    },
    async () =>
      withDatabase("list_my_invitations", "Try again in a moment.", async () => {
        const invitations = (await listInvitationsFor(db, tenant.userId)).map(toShape);
        const text =
          invitations.length === 0
            ? "No invitations are waiting for you."
            : `${invitations.length} invitation(s) waiting: ` +
              invitations
                .map((i) => `"${i.company}" as ${i.role}, from ${i.invited_by} (invitation ${i.invitation_id}, until ${i.expires_at})`)
                .join("; ") +
              ".";
        return { content: [{ type: "text" as const, text }], structuredContent: { invitations } };
      }),
  );

  server.registerTool(
    "accept_invitation",
    {
      title: "Accept an invitation",
      description:
        "Join a company the user was invited to, by its invitation_id from list_my_invitations. It asks the user to " +
        "confirm first (they type JOIN); a client without forms gets a confirmation_token instead. After joining, " +
        "the user reconnects this server and chooses that company to work in it. Only call it when the user asks to " +
        "accept that invitation.",
      inputSchema: z.strictObject({ invitation_id: invitationIdInput, confirmation_token: confirmationTokenInput }),
      outputSchema: z.object({ company: z.string(), role: z.enum(["admin", "member"]) }),
      annotations: {
        title: "Accept an invitation",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ invitation_id, confirmation_token }, ctx) =>
      withDatabase("accept_invitation", "You didn't join. Try again in a moment.", async () => {
        const invitation = await findInvitationFor(db, invitation_id, tenant.userId);
        if (!invitation) {
          return toolError("No such invitation is waiting for you (it may have expired or been answered). Check list_my_invitations.", "not_found");
        }
        const gate = await confirm.gate(
          ctx,
          {
            tool: "accept_invitation",
            args: { invitation_id },
            what:
              `Join the company "${invitation.company}" as ${invitation.role === "admin" ? "an admin" : "a member"}, ` +
              `invited by ${invitation.invitedBy}. Its admins will see your name and email.`,
            word: "JOIN",
            wordLabel: "the word JOIN",
          },
          confirmation_token,
        );
        if (!gate.ok) return gate.result;
        // Claim it once: a second accept at the same moment finds it answered.
        if (!(await answerInvitation(db, invitation_id, "accepted"))) {
          return toolError("That invitation was already answered. Check list_my_invitations.");
        }
        if (!(await findMembership(db, tenant.userId, invitation.orgId))) {
          try {
            await members.add(tenant.userId, invitation.orgId, invitation.role);
          } catch (error) {
            await reopenInvitation(db, invitation_id);
            throw error;
          }
        }
        const text =
          `You joined "${invitation.company}" as ${invitation.role === "admin" ? "an admin" : "a member"}. To work in ` +
          "it, reconnect this server and choose it.";
        return { content: [{ type: "text" as const, text }], structuredContent: { company: invitation.company, role: invitation.role } };
      }),
  );

  server.registerTool(
    "decline_invitation",
    {
      title: "Decline an invitation",
      description:
        "Turn down an invitation the user doesn't want, by its invitation_id from list_my_invitations. The company " +
        "would have to invite them again. Only call it when the user asks to decline that invitation.",
      inputSchema: z.strictObject({ invitation_id: invitationIdInput }),
      outputSchema: z.object({ declined: z.boolean() }),
      annotations: {
        title: "Decline an invitation",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ invitation_id }) =>
      withDatabase("decline_invitation", "Nothing changed. Try again in a moment.", async () => {
        const invitation = await findInvitationFor(db, invitation_id, tenant.userId);
        if (!invitation || !(await answerInvitation(db, invitation_id, "rejected"))) {
          return toolError("No such invitation is waiting for you (it may have expired or been answered). Check list_my_invitations.", "not_found");
        }
        return { content: [{ type: "text" as const, text: "Declined. That company would have to invite you again." }], structuredContent: { declined: true } };
      }),
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member from the company",
      description:
        "Remove someone from your company by their email. They lose access on their very next request, even " +
        "with a token they already have. Their account and any other companies they belong to are kept. You " +
        "can't remove yourself or the last admin. Only company admins can use this tool. It asks the user to " +
        "confirm first (they type the member's email); a client without forms gets a confirmation_token instead.",
      inputSchema: z.strictObject({
        email: email("email").describe("The email address of the member to remove."),
        confirmation_token: confirmationTokenInput,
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
    async ({ email: who, confirmation_token }, ctx) => {
      if (tenant.role !== "admin") return forbidden("remove members");
      return withDatabase("remove_member", "Nobody was removed. Try again in a moment.", async () => {
        const member = await findMemberByEmail(db, tenant.orgId, who);
        if (!member) return toolError(`${who} isn't in your company. Nothing was changed.`, "not_found");
        if (member.userId === tenant.userId) {
          return toolError("You can't remove yourself. Ask another admin of your company to do it.");
        }
        if (member.role === "admin" && (await countAdmins(db, tenant.orgId)) <= 1) {
          return toolError(`${who} is the company's last admin. Make someone else an admin first.`);
        }
        // Asked only once every check has passed, and the checks run again
        // on the confirmed call (the member may have left or become the last
        // admin in the meantime).
        const gate = await confirm.gate(
          ctx,
          {
            tool: "remove_member",
            args: { email: who },
            what:
              `Remove ${who} (${member.role}) from your company. They lose access to its data on their very next ` +
              "request; their account and their other companies are kept.",
            word: who,
            wordLabel: "the member's email address",
          },
          confirmation_token,
        );
        if (!gate.ok) return gate.result;
        // The last-admin rule again, atomically with the delete: another
        // admin may have been removed since the check above.
        if (!(await members.remove(member.memberId, tenant.orgId))) {
          return toolError(`${who} is now the company's last admin, so they weren't removed. Make someone else an admin first.`);
        }
        return {
          content: [{ type: "text" as const, text: `Removed ${who} from your company. Their next request will be refused.` }],
          structuredContent: { email: who },
        };
      });
    },
  );
}
