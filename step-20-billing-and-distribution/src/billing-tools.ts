// The plan tools (step 20, BILLING.md):
//  - get_my_plan:  the company's plan and this month's usage, with a small
//                  widget. No checkout inside it: at most an upgrade link the
//                  host opens outside the chat.
//  - upgrade_plan: owners and admins only. Creates a Stripe Checkout session
//                  for the signed-in company and asks the client to open it
//                  with a URL-mode elicitation, so card details never pass
//                  through the chat, the model or this server. Clients
//                  without URL elicitation get the plain link instead.
// The plan changes only when Stripe's webhook says the payment succeeded.
// Neither tool counts against the plan (FREE_TOOLS in src/plans.ts).
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { inputRequired, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCompanyPlan } from "./billing";
import type { CheckoutStart } from "./billing-checkout";
import type { Usage } from "./company-usage";
import { declaredUrlElicitation, type Confirmer } from "./confirm";
import { safeErrorFields, toolError } from "./errors";
import { METERS, METER_WORDS, PAID_PLANS, PLANS, type PaidPlanId, type PlanId } from "./plans";
import { resetDay } from "./plan-meter";
import type { TenantContext } from "./tenant";
import type { TenantRunner } from "./tenant-db";
import type { CompanyUsageHandle } from "./user-state";
import { WIDGETS } from "./widgets";

export const CHECKOUT_KEY = "checkout"; // the inputRequests key of the URL elicitation

export interface BillingDeps {
  usage: CompanyUsageHandle;
  // The sealed /billing/upgrade link for this person and plan (src/billing-link.ts).
  link: (plan: PaidPlanId) => Promise<string>;
  // Starts a Checkout for this company (src/billing-checkout.ts).
  checkout: (plan: PaidPlanId) => Promise<CheckoutStart>;
  // A client listed in a directory that forbids selling inside it (ChatGPT):
  // limits stay, prices and upgrade links don't (UPGRADE_LINKS_HIDDEN_FOR).
  hideUpsell: boolean;
}

const fmt = (n: number) => n.toLocaleString("en-US");
const RANK: Record<PlanId, number> = { free: 0, pro: 1, team: 2 };

const planOutput = z.object({
  plan: z.enum(["free", "pro", "team"]),
  plan_name: z.string(),
  status: z.string().describe("Stripe's subscription status, or 'none' for a company that never paid."),
  period: z.string().describe("The usage month, e.g. 2026-12 (UTC)."),
  resets_at: z.string().describe("When this month's counts go back to zero, ISO 8601."),
  usage: z.array(z.object({ meter: z.enum(METERS), label: z.string(), used: z.number(), limit: z.number(), percent: z.number() })),
  is_admin: z.boolean(),
  upgrades: z
    .array(z.object({ plan: z.enum(PAID_PLANS), name: z.string(), price_usd_per_month: z.number(), link: z.string().nullable() }))
    .describe("Higher plans. link opens Stripe Checkout in the browser, outside the chat; null for members, who must ask an admin."),
});

export function registerBillingTools(server: McpServer, inTenant: TenantRunner, tenant: TenantContext, deps: BillingDeps, confirm: Confirmer): void {
  // registerAppTool (MCP Apps) links the widget with the standard
  // _meta.ui.resourceUri, as get_report_status does.
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Show my company's plan and usage",
      description:
        "Show the signed-in company's Stockroom plan (Free, Pro or Team), how much of this month's limits it has used " +
        "(tool calls and report-months), when the counts reset, and, for owners and admins, links to upgrade that open " +
        "Stripe Checkout in the browser. Use it when the user asks about their plan, usage, limits or billing, or " +
        "after a 'plan limit reached' message. It never counts against the plan. It can't change the plan: use " +
        "upgrade_plan for that.",
      inputSchema: z.strictObject({}),
      outputSchema: planOutput,
      annotations: { title: "Show my plan and usage", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.myPlan.uri } },
    },
    async () => {
      // Neon is the source of truth: copy its plan to the counter, which
      // repairs a copy the webhook missed (an older copy is ignored there).
      let status = "none";
      try {
        const stored = await inTenant((tx) => getCompanyPlan(tx, tenant.orgId));
        status = stored.status;
        await deps.usage.setPlan(stored.plan, stored.planEventCreated);
      } catch (error) {
        console.warn("get_my_plan: couldn't read the plan from Neon; showing the counter's copy", safeErrorFields(error));
      }
      const snap = await deps.usage.snapshot();
      if (!snap.ok) return toolError("Your company's usage couldn't be opened for this sign-in. Sign in again, then retry.", "state");
      const usage: Usage = snap.usage;
      const isAdmin = tenant.role === "admin";
      const higher = deps.hideUpsell ? [] : PAID_PLANS.filter((p) => RANK[p] > RANK[usage.plan]);
      const upgrades = await Promise.all(
        higher.map(async (p) => ({ plan: p, name: PLANS[p].name, price_usd_per_month: PLANS[p].priceUsdPerMonth, link: isAdmin ? await deps.link(p) : null })),
      );
      const rows = METERS.map((meter) => ({
        meter,
        label: METER_WORDS[meter].many,
        used: usage.used[meter],
        limit: usage.limits[meter],
        percent: usage.limits[meter] === 0 ? 100 : Math.min(100, Math.round((usage.used[meter] / usage.limits[meter]) * 100)),
      }));
      const lines = [
        `Plan: ${PLANS[usage.plan].name}${status !== "none" ? ` (subscription ${status})` : ""}. Usage for ${usage.period} (resets ${resetDay(usage.resetsAt)}, UTC):`,
        ...rows.map((r) => `- ${r.label}: ${fmt(r.used)} of ${fmt(r.limit)} (${r.percent}%)`),
      ];
      if (upgrades.length > 0) {
        lines.push(
          isAdmin
            ? `To upgrade, open one of these links in the browser (Stripe Checkout, test mode); the plan changes once Stripe confirms the payment:\n${upgrades.map((u) => `- ${u.name}, $${u.price_usd_per_month}/month: ${u.link}`).join("\n")}`
            : `Higher plans: ${upgrades.map((u) => `${u.name} ($${u.price_usd_per_month}/month)`).join(", ")}. Only an owner or admin of the company can upgrade.`,
        );
      }
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        structuredContent: { plan: usage.plan, plan_name: PLANS[usage.plan].name, status, period: usage.period, resets_at: usage.resetsAt, usage: rows, is_admin: isAdmin, upgrades },
      };
    },
  );

  // Not offered at all to an app listed where selling isn't allowed.
  if (deps.hideUpsell) return;

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Start an upgrade of the signed-in company to the Pro or Team plan. Only owners and admins can. It opens " +
        "Stripe's own Checkout page (test mode) in the browser, outside the chat: never ask the user for card " +
        "details. The plan changes only after Stripe confirms the payment; then get_my_plan shows it. Use it when an " +
        "admin asks to upgrade or after a 'plan limit reached' message, and only when they asked to.",
      inputSchema: z.strictObject({ plan: z.enum(PAID_PLANS).describe("The plan to move to: pro ($29/month) or team ($99/month).") }),
      outputSchema: z.object({
        plan: z.enum(PAID_PLANS),
        status: z.enum(["checkout_opened", "checkout_link", "already_on_plan"]),
        checkout_url: z.string().nullable(),
      }),
      annotations: {
        title: "Upgrade the company's plan",
        readOnlyHint: false,
        // It creates a checkout page; nothing is charged until the person pays
        // on Stripe's page.
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ plan }, ctx) => {
      const name = PLANS[plan].name;
      if (tenant.role !== "admin") {
        return toolError(`Only an owner or admin of the company can change its plan, so no checkout was opened. Ask an owner or admin to upgrade to ${name}.`, "forbidden");
      }
      // The retry after the URL elicitation: the person opened (or closed)
      // the checkout page. Nothing has changed yet; only the webhook changes it.
      const returned = await confirm.sealed(ctx, "upgrade_plan", { plan });
      if (returned) {
        const text =
          `Stripe Checkout for the ${name} plan was opened outside the chat. The plan changes only when Stripe confirms ` +
          "the payment (usually seconds after paying). Call get_my_plan to check; if it still shows the old plan, the " +
          "payment wasn't completed.";
        return { content: [{ type: "text" as const, text }], structuredContent: { plan, status: "checkout_opened" as const, checkout_url: null } };
      }
      const current = await deps.usage.snapshot();
      if (current.ok && RANK[current.usage.plan] >= RANK[plan]) {
        const text = `The company is already on the ${PLANS[current.usage.plan].name} plan, so there's nothing to upgrade to ${name}.`;
        return { content: [{ type: "text" as const, text }], structuredContent: { plan, status: "already_on_plan" as const, checkout_url: null } };
      }
      let started: CheckoutStart;
      try {
        started = await deps.checkout(plan);
      } catch (error) {
        console.error("upgrade_plan: couldn't start checkout", { requestId: tenant.requestId, ...safeErrorFields(error) });
        return toolError("Stripe Checkout couldn't be opened right now, so nothing changed. Try again in a minute.", "billing");
      }
      if (!started.ok) return toolError(`Only an owner or admin of the company can change its plan, so no checkout was opened.`, "forbidden");

      const message =
        `Open Stripe Checkout to move your company to the ${name} plan ($${PLANS[plan].priceUsdPerMonth}/month, test mode). ` +
        "You pay on Stripe's page; your card details never pass through this chat.";
      if (declaredUrlElicitation(ctx)) {
        return inputRequired({
          inputRequests: { [CHECKOUT_KEY]: inputRequired.elicitUrl({ message, url: started.url }) },
          requestState: await confirm.seal(ctx, "upgrade_plan", { plan }, started.sessionId),
        });
      }
      // The fallback: the plain link, to open in the browser.
      const text =
        `${message} Open this link in your browser: ${started.url} ` +
        "The plan changes only when Stripe confirms the payment; then get_my_plan shows it. Never ask the user for card details in the chat.";
      return { content: [{ type: "text" as const, text }], structuredContent: { plan, status: "checkout_link" as const, checkout_url: started.url } };
    },
  );
}
