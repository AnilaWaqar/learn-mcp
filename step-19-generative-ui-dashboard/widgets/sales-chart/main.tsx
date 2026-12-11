// SalesChart: the screen for get_sales_summary and get_sales_forecast (MCP
// Apps), built from the widget library's KpiRow and BarChart (step 19).
//
// The totals for the whole range as KPI cards, then a bar chart of revenue,
// one bar per month, product or customer (whatever the model grouped by),
// with a one-sentence summary in words and the same numbers as a table, so
// nothing is shown by colour or shape alone.
//
// A forecast (get_sales_forecast) is the actual months as solid bars and the
// forecast months as pale "est." bars, with a sentence saying it's an estimate.
//
// It only displays what the tool returned. It calls no tools: a different
// grouping or date range is a new question for the model, which calls
// get_sales_summary again, and the host passes the new result in.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../_shared/theme.css";
import { useWidget } from "../_shared/useWidget";
import { BarChart, Empty, Failed, KpiRow, Loading, formatMoney, money, num, whole, type Bar } from "../_lib";

type Group = "month" | "product" | "customer";
type Row = Record<string, string | number | boolean | null>;

interface Summary {
  group_by: Group;
  rows: Row[];
  totals: { orders?: number; units_sold?: number; revenue?: number };
}

interface ForecastResult {
  kind: "forecast";
  currency: string | null;
  history: { month: string; revenue: number }[];
  forecast: { month: string; revenue: number; estimate: true }[];
  trend_per_month: number;
}

function Forecast({ data }: { data: ForecastResult }) {
  const bars: Bar[] = [
    ...data.history.map((month) => ({ label: month.month, value: month.revenue })),
    ...data.forecast.map((month) => ({ label: month.month, value: month.revenue, estimate: true })),
  ];
  const first = data.forecast[0]!;
  const last = data.forecast.at(-1)!;
  const total = data.forecast.reduce((sum, month) => sum + month.revenue, 0);
  return (
    <div className="widget">
      <KpiRow
        title="Sales forecast (estimate)"
        items={[
          { label: `Estimated revenue, ${first.month} to ${last.month}`, value: formatMoney(total, data.currency) },
          { label: "Trend per month", value: `${data.trend_per_month >= 0 ? "+" : "−"}${formatMoney(Math.abs(data.trend_per_month), data.currency)}` },
          { label: "Based on", value: `${data.history.length} months` },
        ]}
      />
      <BarChart
        bars={bars}
        valueLabel="Revenue"
        groupLabel="Month"
        format={(value) => formatMoney(value, data.currency)}
        caption={
          `Actual revenue for ${data.history[0]!.month} to ${data.history.at(-1)!.month}, then an ESTIMATE for ` +
          `${first.month} to ${last.month} (pale bars marked est.), from a straight-line trend. It doesn't know about seasons or promotions.`
        }
      />
    </div>
  );
}

const GROUP_LABELS: Record<Group, string> = { month: "Month", product: "Product", customer: "Customer" };

// The tool's rows, whatever the grouping, as bars.
function toBars(summary: Summary): Bar[] {
  return summary.rows.map((row) => ({
    label: String(row[summary.group_by] ?? "?"),
    detail: summary.group_by === "product" ? String(row.category ?? "") : summary.group_by === "customer" ? String(row.city ?? "") : null,
    value: num(row.revenue),
    extras: [
      { label: "Orders", value: whole.format(num(row.orders)) },
      { label: "Units", value: whole.format(num(row.units_sold)) },
    ],
  }));
}

// A short sentence that says what the chart shows, for screen readers and
// for anyone who'd rather read than look.
function describe(summary: Summary, bars: Bar[]): string {
  const total = num(summary.totals.revenue);
  if (summary.group_by === "month") {
    const best = bars.reduce((a, b) => (b.value > a.value ? b : a));
    return (
      `Revenue for ${bars.length} month${bars.length === 1 ? "" : "s"}, from ${bars[0]!.label} to ${bars.at(-1)!.label}: ` +
      `${money.format(total)} in all. The best month was ${best.label}, with ${money.format(best.value)}.`
    );
  }
  const top = bars[0]!;
  const share = total > 0 ? Math.round((top.value / total) * 100) : 0;
  return (
    `The top ${bars.length} ${summary.group_by}${bars.length === 1 ? "" : "s"} by revenue. ` +
    `${top.label} leads with ${money.format(top.value)}, ${share}% of all revenue (${money.format(total)}).`
  );
}

function SalesChart() {
  const { connected, error, result } = useWidget<Summary | ForecastResult>("SalesChart");

  if (error) return <Failed message={`Couldn't connect to the chat: ${error.message}`} />;
  if (!connected || !result) return <Loading what="the sales summary" />;
  if (result.isError || !result.data) return <Failed message={result.text || "The sales tool failed."} />;

  if ("kind" in result.data && result.data.kind === "forecast") return <Forecast data={result.data} />;
  const summary = result.data as Summary;
  const bars = toBars(summary);
  // No rows: the tool's own text says why (no data yet, or a narrow range).
  if (bars.length === 0) return <Empty message={result.text || "No sales."} />;
  const group = summary.group_by;

  return (
    <div className="widget">
      <KpiRow
        title={`Revenue by ${group}`}
        items={[
          { label: "Revenue", value: money.format(num(summary.totals.revenue)) },
          { label: "Orders", value: whole.format(num(summary.totals.orders)) },
          { label: "Units sold", value: whole.format(num(summary.totals.units_sold)) },
        ]}
      />
      <BarChart
        bars={bars}
        valueLabel="Revenue"
        groupLabel={GROUP_LABELS[group]}
        format={(value) => money.format(value)}
        caption={describe(summary, bars)}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
