// The plan check on every tool call (step 20, BILLING.md).
//
// Like the rate limit (src/write-limit.ts), this wraps server.registerTool
// once, in createServer, before any tool is registered, so no tool can be
// added without it. Before a tool runs, it asks the company's usage counter
// (one Durable Object per company, src/company-usage.ts) for one tool call:
// checked against the company's plan and counted in one step. A call past the
// limit is refused before the tool runs, isn't counted, and gets a message
// that says which limit, when it resets, and how to upgrade outside the chat.
//
// The model, the widget and the tool description are never what enforces the
// limit: the server is (book lesson 17.9).
import type { McpServer } from "@modelcontextprotocol/server";
import type { Consumed, Usage } from "./company-usage";
import { safeErrorFields, toolError } from "./errors";
import { FREE_TOOLS, METER_WORDS, PLANS, planStillAllows, type Meter, type PlanId } from "./plans";
import { companyUsageFor } from "./user-state";

// What a tool that spends more than one unit (a sales report) gets: the
// company's counter and the caller's upgrade hint.
export interface PlanGuard {
  usage: {
    snapshot(): Promise<{ ok: true; usage: Usage } | { ok: false; error: "not_your_company" }>;
    consume(meter: Meter, units: number): Promise<Consumed>;
    refund(meter: Meter, units: number): Promise<unknown>;
  };
  hint: UpgradeHint;
}

export interface UsageMeter {
  consume(meter: Meter, units: number): Promise<Consumed>;
}

const fmt = (n: number) => n.toLocaleString("en-US");

// "1 January 2027"
export function resetDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

// The words of a "limit reached" message, without the upgrade part.
export function limitReachedText(meter: Meter, asked: number, usage: Usage): string {
  const words = METER_WORDS[meter];
  const plan = PLANS[usage.plan];
  return (
    `Plan limit reached: your company's ${plan.name} plan includes ${fmt(usage.limits[meter])} ${words.many} a month, ` +
    `${fmt(usage.used[meter])} are used this month, and this needs ${fmt(asked)} more. Nothing was done this time. ` +
    `The count resets on ${resetDay(usage.resetsAt)} (UTC).`
  );
}

// How to upgrade, for this caller. Built in server.ts, where the caller's
// role, app and the server's address are known.
export type UpgradeHint = (meter: Meter) => Promise<string>;

export async function planLimitError(meter: Meter, asked: number, usage: Usage, hint: UpgradeHint) {
  let upgrade: string;
  try {
    upgrade = await hint(meter);
  } catch (error) {
    console.error("plan limit: couldn't build the upgrade hint", safeErrorFields(error));
    upgrade = "An owner or admin can upgrade with the upgrade_plan tool.";
  }
  return toolError(`${limitReachedText(meter, asked, usage)} ${upgrade}`.trim(), "plan_limit");
}

export function meterToolCalls(server: McpServer, meter: UsageMeter, hint: UpgradeHint): void {
  const register = server.registerTool.bind(server);
  type Handler = (...args: unknown[]) => unknown;
  const wrapped = (name: string, config: unknown, handler: Handler) => {
    if (FREE_TOOLS.has(name)) return register(name, config as never, handler as never);
    const metered: Handler = async (...args) => {
      let result: Consumed;
      try {
        result = await meter.consume("calls", 1);
      } catch (error) {
        // Fail closed, like the rate limit: an unchecked call isn't allowed.
        console.error(`${name}: plan check failed`, safeErrorFields(error));
        return toolError("This call couldn't be checked against your company's plan right now, so nothing was done. Try again in a moment.", "state");
      }
      if (result.ok) return handler(...args);
      if (result.error === "not_your_company") {
        return toolError("Your company's usage couldn't be opened for this sign-in, so nothing was done. Sign in again, then retry.", "state");
      }
      return planLimitError(result.meter, result.asked, result.usage, hint);
    };
    return register(name, config as never, metered as never);
  };
  server.registerTool = wrapped as unknown as typeof server.registerTool;
}

// Step 20 (BILLING.md): background work re-checks the plan at run time. A
// report started on a plan stops if the company has since moved to a lower
// one (it cancelled, or stopped paying), instead of finishing on a plan the
// company no longer has. It reads the plan the per-call check reads: the
// company's usage counter, which the Stripe webhook updates right after it
// saves the change in Neon (and get_my_plan re-copies from Neon). Returns the
// reason to record, or null when the plan still allows it.
export async function planNoLongerAllows(env: Env, orgId: string, startedOn: PlanId | undefined): Promise<string | null> {
  if (!startedOn) return null;
  const snap = await companyUsageFor(env.COMPANY_USAGE, { orgId }).snapshot();
  if (!snap.ok) throw new Error("the company's usage counter couldn't be read");
  const current = snap.usage.plan;
  if (planStillAllows(startedOn, current)) return null;
  return `the company's plan changed from ${PLANS[startedOn].name} to ${PLANS[current].name} while it was queued; start it again on the current plan`;
}
