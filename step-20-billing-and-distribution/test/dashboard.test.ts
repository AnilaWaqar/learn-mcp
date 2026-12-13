import { describe, expect, it } from "vitest";
import { TOOL_SCOPES } from "../src/scopes";
import monthlySalesReviewSkill from "../src/skills/monthly-sales-review/SKILL.md";
import salesDashboardSkill from "../src/skills/sales-dashboard/SKILL.md";
import { MAX_PANELS, PANEL_KINDS, PERIODS, dashboardInput, describeDashboard, draftPanel, resolvePeriod, type Dashboard } from "../src/dashboard";

// The dashboard's approved parts (step 19), offline: what the schema lets the
// model ask for, how periods become dates, and the text answer. The data in
// each panel, per company and per user, is in tests/tenancy/dashboard.test.ts.

const valid = { title: "Last quarter", period: "last_quarter", panels: [{ kind: "kpis" }] };
const refusal = (input: unknown) => {
  const parsed = dashboardInput.safeParse(input);
  return parsed.success ? null : parsed.error.issues.map((issue) => issue.message).join(" ");
};

describe("show_dashboard's input: approved parts only", () => {
  it("accepts every panel kind", () => {
    expect(PANEL_KINDS).toHaveLength(8);
    const panels = [{ kind: "kpis" }, { kind: "ranking", by: "customer" }, { kind: "forecast" }, { kind: "draft" }];
    const parsed = dashboardInput.parse({ ...valid, panels });
    // Defaults the model may leave out.
    expect(parsed.panels[1]).toEqual({ kind: "ranking", by: "customer", limit: 5 });
    expect(parsed.panels[2]).toEqual({ kind: "forecast", months: 3 });
  });

  it("refuses a panel kind it doesn't know, and lists the ones it does", () => {
    const message = refusal({ ...valid, panels: [{ kind: "pie_chart" }] });
    expect(message).toContain("must be one of");
    for (const kind of PANEL_KINDS) expect(message).toContain(kind);
  });

  it("refuses markup, extra fields and a company or user, whatever they're called", () => {
    expect(refusal({ ...valid, panels: [{ kind: "kpis", html: "<script>alert(1)</script>" }] })).not.toBeNull();
    expect(refusal({ ...valid, org_id: "someone-else" })).not.toBeNull();
    expect(refusal({ ...valid, panels: [{ kind: "draft", user_id: "someone-else" }] })).not.toBeNull();
  });

  it(`keeps a dashboard small: 1 to ${MAX_PANELS} panels, at most 10 rows a panel`, () => {
    expect(refusal({ ...valid, panels: [] })).toContain("at least one");
    expect(refusal({ ...valid, panels: Array.from({ length: MAX_PANELS + 1 }, () => ({ kind: "kpis" })) })).toContain(`at most ${MAX_PANELS}`);
    expect(refusal({ ...valid, panels: [{ kind: "orders", limit: 50 }] })).toContain("at most 10");
    expect(refusal({ ...valid, panels: [{ kind: "forecast", months: 12 }] })).toContain("at most 6");
  });

  it("needs from and to with a custom period, and only then", () => {
    expect(refusal({ ...valid, period: "custom" })).toContain("needs both from and to");
    expect(refusal({ ...valid, from: "2025-01-01", to: "2025-03-31" })).toContain('only with period "custom"');
    expect(refusal({ ...valid, period: "custom", from: "2025-03-31", to: "2025-01-01" })).toContain("on or before");
    expect(refusal({ ...valid, period: "custom", from: "2025-01-01", to: "2025-03-31" })).toBeNull();
  });
});

describe("periods", () => {
  const today = new Date("2026-12-11T10:00:00Z");

  it.each([
    ["this_month", "December 2026", "2026-12-01", "2026-12-31", "November 2026"],
    ["last_month", "November 2026", "2026-11-01", "2026-11-30", "October 2026"],
    ["this_quarter", "Q4 2026", "2026-10-01", "2026-12-31", "Q3 2026"],
    ["last_quarter", "Q3 2026", "2026-07-01", "2026-09-30", "Q2 2026"],
    ["this_year", "2026", "2026-01-01", "2026-12-31", "2025"],
    ["last_year", "2025", "2025-01-01", "2025-12-31", "2024"],
  ] as const)("%s is %s, against %s", (period, label, from, to, previous) => {
    const resolved = resolvePeriod({ period }, today);
    expect(resolved).toMatchObject({ label, from, to });
    expect(resolved.previous.label).toBe(previous);
  });

  it("goes back across a year end", () => {
    expect(resolvePeriod({ period: "last_month" }, new Date("2026-01-15T00:00:00Z"))).toMatchObject({
      label: "December 2025",
      previous: { label: "November 2025", from: "2025-11-01", to: "2025-11-30" },
    });
    expect(resolvePeriod({ period: "last_quarter" }, new Date("2026-02-01T00:00:00Z")).label).toBe("Q4 2025");
  });

  it("compares whole calendar months with the months just before them", () => {
    expect(resolvePeriod({ period: "custom", from: "2025-03-01", to: "2025-03-31" }, today)).toMatchObject({
      label: "March 2025",
      previous: { label: "February 2025", from: "2025-02-01", to: "2025-02-28" },
    });
    expect(resolvePeriod({ period: "custom", from: "2025-01-01", to: "2025-12-31" }, today).previous).toEqual({
      label: "2024-01-01 to 2024-12-31",
      from: "2024-01-01",
      to: "2024-12-31",
    });
  });

  it("compares any other custom range with the same number of days just before it", () => {
    expect(resolvePeriod({ period: "custom", from: "2025-03-05", to: "2025-03-15" }, today).previous).toEqual({
      label: "2025-02-22 to 2025-03-04",
      from: "2025-02-22",
      to: "2025-03-04",
    });
  });
});

describe("the text answer", () => {
  const dashboard: Dashboard = {
    title: "Last quarter",
    period: { label: "Q3 2025", from: "2025-07-01", to: "2025-09-30", previous_label: "Q2 2025" },
    currency: "USD",
    panels: [
      {
        kind: "kpis",
        title: "Q3 2025 against Q2 2025",
        current: { revenue: 1200, orders: 12, units: 30, average_order: 100 },
        previous: { revenue: 1000, orders: 12, units: 0, average_order: 83.33 },
        previous_label: "Q2 2025",
      },
      { kind: "forecast", title: "Forecast", history: [], forecast: [{ month: "2025-10", revenue: 500, estimate: true }], note: null },
      draftPanel(null),
    ],
  };

  it("carries every number, so a client without screens gets the same dashboard", () => {
    const text = describeDashboard(dashboard);
    expect(text).toContain("Revenue: USD 1200 (+20% on USD 1000)");
    expect(text).toContain("Orders: 12 (no change on 12)");
    expect(text).toContain("Units: 30 (new (nothing the period before) on 0)");
  });

  it("calls a forecast an estimate, and says why a draft couldn't be shown", () => {
    const text = describeDashboard(dashboard);
    expect(text).toContain("ESTIMATE, not actual sales");
    expect(text).toContain("2025-10: about USD 500 (estimate)");
    expect(text).toContain("couldn't be opened for this sign-in");
  });
});

describe("the sales-dashboard skill", () => {
  it("names only real tools and real panel kinds, and holds no company's data", () => {
    const tools = new Set(Object.keys(TOOL_SCOPES));
    const named = [...salesDashboardSkill.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1]!);
    expect(named.length).toBeGreaterThan(5);
    // Tool names, period names and the few argument names it mentions.
    const known = new Set([...tools, ...PERIODS, "group_by"]);
    for (const name of named) expect(known.has(name), name).toBe(true);
    for (const kind of PANEL_KINDS) expect(salesDashboardSkill).toContain(`\`${kind}\``);
    expect(salesDashboardSkill).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
    expect(salesDashboardSkill).not.toMatch(/org_id|orgId/);
  });

  it("is what the monthly review now builds on", () => {
    expect(monthlySalesReviewSkill).toContain("show_dashboard");
    expect(monthlySalesReviewSkill).toContain('version: "1.3.0"');
  });
});
