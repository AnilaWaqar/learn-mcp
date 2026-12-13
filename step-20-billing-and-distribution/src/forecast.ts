// The sales forecast behind get_sales_forecast and the dashboard's forecast
// panel (step 19). It is deliberately simple, so a learner and a client can
// check it by hand:
//
//   1. Take revenue by month for the last 12 months that have sales, ending
//      at the last COMPLETE month (the current month is still filling up, so
//      it would drag the trend down).
//   2. Fit a straight line through them (least squares).
//   3. Extend the line 1 to 6 months.
//
// Every forecast month is labelled `estimate: true`, in the data and in the
// text, so neither the model nor the screen can pass it off as a real number.
// With fewer than MIN_MONTHS of history there's no forecast at all.
import type { Tx } from "./db";

export const MIN_MONTHS = 6;
export const HISTORY_MONTHS = 12;
export const MAX_AHEAD = 6;

export interface MonthRevenue {
  month: string; // YYYY-MM
  revenue: number;
}

export interface ForecastMonth extends MonthRevenue {
  estimate: true;
}

export type Forecast =
  | { ok: true; history: MonthRevenue[]; forecast: ForecastMonth[]; slope: number }
  | { ok: false; reason: string; months: number };

// "2025-12" plus n months, as YYYY-MM.
export function addMonths(month: string, n: number): string {
  const [year, m] = month.split("-").map(Number) as [number, number];
  const index = year * 12 + (m - 1) + n;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

const cents = (value: number) => Math.round(value * 100) / 100;

// Pure: the history in, the forecast out. The history may have gaps (a month
// with no sales isn't returned by the query); inside the window they count
// as zero, because "no sales that month" is real data.
export function forecastFrom(rows: MonthRevenue[], ahead: number): Forecast {
  if (rows.length === 0) {
    return { ok: false, reason: `A forecast needs at least ${MIN_MONTHS} complete months of sales; the company has none yet.`, months: 0 };
  }
  const sorted = [...rows].sort((a, b) => a.month.localeCompare(b.month));
  const last = sorted.at(-1)!.month;
  const byMonth = new Map(sorted.map((row) => [row.month, row.revenue]));
  const first = sorted[0]!.month;
  const history: MonthRevenue[] = [];
  for (let i = HISTORY_MONTHS - 1; i >= 0; i--) {
    const month = addMonths(last, -i);
    if (month < first) continue; // before the company's first sale: not history
    history.push({ month, revenue: byMonth.get(month) ?? 0 });
  }
  if (history.length < MIN_MONTHS) {
    return {
      ok: false,
      reason: `A forecast needs at least ${MIN_MONTHS} complete months of sales; the company has ${history.length}.`,
      months: history.length,
    };
  }
  // Least squares through (0, r0), (1, r1), ...
  const n = history.length;
  const meanX = (n - 1) / 2;
  const meanY = history.reduce((sum, row) => sum + row.revenue, 0) / n;
  let top = 0;
  let bottom = 0;
  history.forEach((row, x) => {
    top += (x - meanX) * (row.revenue - meanY);
    bottom += (x - meanX) ** 2;
  });
  const slope = bottom === 0 ? 0 : top / bottom;
  const forecast: ForecastMonth[] = Array.from({ length: Math.min(Math.max(ahead, 1), MAX_AHEAD) }, (_, i) => ({
    month: addMonths(last, i + 1),
    // A trend can point below zero; revenue can't.
    revenue: cents(Math.max(0, meanY + slope * (n - 1 + i + 1 - meanX))),
    estimate: true as const,
  }));
  return { ok: true, history, forecast, slope: cents(slope) };
}

// Revenue by month, for every complete month before `beforeMonth` (YYYY-MM,
// the current month), newest HISTORY_MONTHS months with sales. Through the
// caller's tenant transaction, so only their company's orders count.
export async function monthlyRevenue(tx: Tx, orgId: string, beforeMonth: string): Promise<MonthRevenue[]> {
  const rows = await tx<{ month: string; revenue: number }[]>`
    SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM')   AS month,
           round(sum(oi.quantity * oi.unit_price), 2)::float8      AS revenue
    FROM public.orders AS o
    JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = ${orgId}
      AND o.order_date < ${`${beforeMonth}-01`}::date
    GROUP BY 1
    ORDER BY 1 DESC
    LIMIT ${HISTORY_MONTHS}`;
  return rows.map((row) => ({ month: row.month, revenue: Number(row.revenue) }));
}

export function describeForecast(result: Extract<Forecast, { ok: true }>, currency: string | null): string {
  const unit = currency ? `${currency} ` : "";
  const history = result.history;
  const trend = result.slope > 0 ? "rising" : result.slope < 0 ? "falling" : "flat";
  return (
    `ESTIMATE, not actual sales: a straight-line trend through revenue for ${history[0]!.month} to ` +
    `${history.at(-1)!.month} (${history.length} complete months; the trend is ${trend}, about ` +
    `${unit}${Math.abs(result.slope)} a month).\n` +
    result.forecast.map((month) => `- ${month.month}: about ${unit}${month.revenue} (estimate)`).join("\n") +
    "\nSay it's an estimate whenever you quote these numbers. It doesn't know about seasons, promotions or new customers."
  );
}
