import { describe, expect, it } from "vitest";
import { MAX_AHEAD, MIN_MONTHS, addMonths, describeForecast, forecastFrom, type MonthRevenue } from "../src/forecast";

// The forecast (step 19) is plain arithmetic, so it's checked offline with
// made-up months: no database, no model.

const months = (start: string, revenues: number[]): MonthRevenue[] =>
  revenues.map((revenue, i) => ({ month: addMonths(start, i), revenue }));

describe("addMonths", () => {
  it("crosses year ends both ways", () => {
    expect(addMonths("2025-11", 3)).toBe("2026-02");
    expect(addMonths("2025-01", -1)).toBe("2024-12");
    expect(addMonths("2025-06", 0)).toBe("2025-06");
  });
});

describe("forecastFrom", () => {
  it("extends a straight line, and labels every forecast month an estimate", () => {
    const result = forecastFrom(months("2025-01", [100, 200, 300, 400, 500, 600]), 3);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.slope).toBe(100);
    expect(result.forecast).toEqual([
      { month: "2025-07", revenue: 700, estimate: true },
      { month: "2025-08", revenue: 800, estimate: true },
      { month: "2025-09", revenue: 900, estimate: true },
    ]);
  });

  it(`refuses with fewer than ${MIN_MONTHS} months, and says how many it has`, () => {
    const result = forecastFrom(months("2025-01", [100, 200, 300]), 3);
    expect(result).toMatchObject({ ok: false, months: 3 });
    if (!result.ok) expect(result.reason).toContain(`at least ${MIN_MONTHS}`);
    expect(forecastFrom([], 3)).toMatchObject({ ok: false, months: 0 });
  });

  it("uses only the last 12 months, and counts a month without sales inside them as zero", () => {
    const rows = months("2024-01", Array.from({ length: 18 }, () => 50)).filter((row) => row.month !== "2025-03");
    const result = forecastFrom(rows, 1);
    if (!result.ok) throw new Error(result.reason);
    expect(result.history).toHaveLength(12);
    expect(result.history[0]!.month).toBe("2024-07");
    expect(result.history.find((row) => row.month === "2025-03")).toEqual({ month: "2025-03", revenue: 0 });
  });

  it("never forecasts negative revenue, and caps how far ahead it goes", () => {
    const result = forecastFrom(months("2025-01", [600, 500, 400, 300, 200, 100]), 99);
    if (!result.ok) throw new Error(result.reason);
    expect(result.forecast).toHaveLength(MAX_AHEAD);
    expect(result.forecast.every((month) => month.revenue >= 0)).toBe(true);
    expect(result.forecast.at(-1)!.revenue).toBe(0);
  });

  it("says ESTIMATE in its text, with the months it's based on", () => {
    const result = forecastFrom(months("2025-01", [100, 120, 140, 160, 180, 200]), 2);
    if (!result.ok) throw new Error(result.reason);
    const text = describeForecast(result, "USD");
    expect(text).toMatch(/^ESTIMATE, not actual sales/);
    expect(text).toContain("2025-01 to 2025-06");
    expect(text).toContain("- 2025-07: about USD 220 (estimate)");
  });
});
