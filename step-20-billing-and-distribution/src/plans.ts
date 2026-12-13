// The plans (step 20, BILLING.md): one table, so a price or a limit is one
// change. Limits are per company per calendar month (UTC).
//
// Two things are metered:
//  - calls:          every tool call counts 1, except the FREE_TOOLS below.
//  - report_months:  a sales report counts 12 for each year it covers; these
//                    are the expensive jobs (a Workflow reading every order).
import { z } from "zod";

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
export const PlanIdSchema = z.enum(PLAN_IDS);
export const PAID_PLANS = ["pro", "team"] as const;
export type PaidPlanId = (typeof PAID_PLANS)[number];

export const METERS = ["calls", "report_months"] as const;
export type Meter = (typeof METERS)[number];

export interface Plan {
  id: PlanId;
  name: string;
  priceUsdPerMonth: number; // what Stripe's test-mode price is set to (npm run stripe:setup)
  limits: Record<Meter, number>;
}

export const PLANS: Record<PlanId, Plan> = {
  free: { id: "free", name: "Free", priceUsdPerMonth: 0, limits: { calls: 1_000, report_months: 12 } },
  pro: { id: "pro", name: "Pro", priceUsdPerMonth: 29, limits: { calls: 20_000, report_months: 120 } },
  team: { id: "team", name: "Team", priceUsdPerMonth: 99, limits: { calls: 100_000, report_months: 600 } },
};

// Higher rank = more. Background work started on a plan stops if the company
// has since moved to a LOWER rank (a cancellation): see planStillAllows.
const RANK: Record<PlanId, number> = { free: 0, pro: 1, team: 2 };

export function planStillAllows(startedOn: PlanId, current: PlanId): boolean {
  return RANK[current] >= RANK[startedOn];
}

// The tools that never count, so a company over its limit can still see its
// usage and upgrade.
export const FREE_TOOLS: ReadonlySet<string> = new Set(["get_my_plan", "upgrade_plan"]);

export const REPORT_MONTHS_PER_YEAR = 12;

// An action that would use at least this share of a monthly limit asks the
// person first (form-mode elicitation stating the share).
export const LARGE_SHARE = 0.1;

export const METER_WORDS: Record<Meter, { one: string; many: string }> = {
  calls: { one: "tool call", many: "tool calls" },
  report_months: { one: "report-month", many: "report-months" },
};

// "2026-12": the usage period, a calendar month in UTC.
export function periodOf(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

// When the period of `now` ends: 00:00 UTC on the 1st of next month.
export function periodResetsAt(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

// Stripe price ID -> plan, from the two price vars. Unknown prices map to null.
export function planForPrice(priceId: string | null | undefined, prices: { pro: string; team: string }): PaidPlanId | null {
  if (!priceId) return null;
  if (prices.pro && priceId === prices.pro) return "pro";
  if (prices.team && priceId === prices.team) return "team";
  return null;
}
