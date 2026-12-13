// CompanyUsage: one Durable Object per COMPANY (step 20, BILLING.md), named
// org:<orgId> from the verified company (tenantObjectName(tenant, "company")),
// never from tool input. It holds two things that must be exact:
//
//  - the company's usage this month, per meter (tool calls, report-months);
//  - a copy of the company's plan. Neon's company_plans is the source of
//    truth; the Stripe webhook copies each change here after saving it, so the
//    check on every tool call needs no database query.
//
// Why a Durable Object: every request for one company reaches this one object,
// which handles one call at a time. Checking and counting happen in one
// synchronous step (no await in between), so twenty calls at the same moment
// with five left get exactly five yeses. One company's object never sees
// another company's calls, so their usage can't count against each other.
//
// Nothing is kept in class fields: the object can be evicted at any time, so
// everything is in its SQLite storage.
import { DurableObject } from "cloudflare:workers";
import { METERS, PLANS, PlanIdSchema, periodOf, periodResetsAt, type Meter, type PlanId } from "./plans";

export const NOT_YOUR_COMPANY = { ok: false, error: "not_your_company" } as const;
export type NotYourCompany = typeof NOT_YOUR_COMPANY;

export interface Usage {
  plan: PlanId;
  period: string; // "2026-12"
  resetsAt: string; // ISO time the period ends
  used: Record<Meter, number>;
  limits: Record<Meter, number>;
}

export type Consumed =
  | { ok: true; usage: Usage } // allowed, and counted
  | { ok: false; error: "limit"; meter: Meter; asked: number; usage: Usage } // not allowed, not counted
  | NotYourCompany;

export class CompanyUsage extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS owner (
        id         INTEGER PRIMARY KEY CHECK (id = 1),
        org_id     TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`);
    // The plan copy: the plan, and the Stripe event time it came from.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS plan (
        id            INTEGER PRIMARY KEY CHECK (id = 1),
        plan          TEXT NOT NULL,
        event_created INTEGER NOT NULL
      )`);
    // One row per month and meter. Old months are kept (small) so a company's
    // history can be read; nothing is ever counted against them again.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS usage (
        period TEXT NOT NULL,
        meter  TEXT NOT NULL,
        used   INTEGER NOT NULL,
        PRIMARY KEY (period, meter)
      )`);
  }

  // The first caller becomes the owner; later callers must be the same
  // company. A second lock on the door in case a name is ever built wrongly.
  private isOwner(orgId: string): boolean {
    if (!orgId) return false;
    const row = this.ctx.storage.sql.exec<{ org_id: string }>("SELECT org_id FROM owner WHERE id = 1").toArray()[0];
    if (!row) {
      this.ctx.storage.sql.exec("INSERT INTO owner (id, org_id, created_at) VALUES (1, ?, ?)", orgId, Date.now());
      return true;
    }
    return row.org_id === orgId;
  }

  private currentPlan(): PlanId {
    const row = this.ctx.storage.sql.exec<{ plan: string }>("SELECT plan FROM plan WHERE id = 1").toArray()[0];
    const parsed = PlanIdSchema.safeParse(row?.plan);
    return parsed.success ? parsed.data : "free";
  }

  private usage(now: number): Usage {
    const plan = this.currentPlan();
    const period = periodOf(now);
    const used = { calls: 0, report_months: 0 } as Record<Meter, number>;
    for (const row of this.ctx.storage.sql.exec<{ meter: string; used: number }>("SELECT meter, used FROM usage WHERE period = ?", period)) {
      if ((METERS as readonly string[]).includes(row.meter)) used[row.meter as Meter] = row.used;
    }
    return { plan, period, resetsAt: periodResetsAt(now), used, limits: { ...PLANS[plan].limits } };
  }

  snapshot(orgId: string): { ok: true; usage: Usage } | NotYourCompany {
    if (!this.isOwner(orgId)) return NOT_YOUR_COMPANY;
    return { ok: true, usage: this.usage(Date.now()) };
  }

  // Check and count in one synchronous step. `units` is how much the call
  // uses; a call that would go past the limit is refused and NOT counted.
  consume(orgId: string, meter: Meter, units: number): Consumed {
    if (!this.isOwner(orgId)) return NOT_YOUR_COMPANY;
    if (!(METERS as readonly string[]).includes(meter) || !Number.isInteger(units) || units < 0) {
      throw new Error("consume needs a known meter and a whole number of units");
    }
    const now = Date.now();
    const before = this.usage(now);
    if (before.used[meter] + units > before.limits[meter]) {
      return { ok: false, error: "limit", meter, asked: units, usage: before };
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO usage (period, meter, used) VALUES (?, ?, ?)
       ON CONFLICT (period, meter) DO UPDATE SET used = used + excluded.used`,
      before.period,
      meter,
      units,
    );
    return { ok: true, usage: this.usage(now) };
  }

  // Gives units back (a report that turned out to exist already). Never below 0.
  refund(orgId: string, meter: Meter, units: number): { ok: true } | NotYourCompany {
    if (!this.isOwner(orgId)) return NOT_YOUR_COMPANY;
    if (!(METERS as readonly string[]).includes(meter) || !Number.isInteger(units) || units < 0) {
      throw new Error("refund needs a known meter and a whole number of units");
    }
    this.ctx.storage.sql.exec("UPDATE usage SET used = max(0, used - ?) WHERE period = ? AND meter = ?", units, periodOf(Date.now()), meter);
    return { ok: true };
  }

  // The webhook's copy of a plan change already saved in Neon. An older event
  // never replaces a newer one (same rule as company_plans.plan_event_created).
  setPlan(orgId: string, plan: PlanId, eventCreated: number): { ok: true; plan: PlanId } | NotYourCompany {
    if (!this.isOwner(orgId)) return NOT_YOUR_COMPANY;
    PlanIdSchema.parse(plan);
    this.ctx.storage.sql.exec(
      `INSERT INTO plan (id, plan, event_created) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET plan = excluded.plan, event_created = excluded.event_created
       WHERE excluded.event_created >= plan.event_created`,
      plan,
      eventCreated,
    );
    return { ok: true, plan: this.currentPlan() };
  }
}
