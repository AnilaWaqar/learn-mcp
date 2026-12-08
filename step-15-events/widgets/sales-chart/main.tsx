// SalesChart: the screen for get_sales_summary (MCP Apps).
//
// A bar chart of revenue, one bar per month, product or customer (whatever the
// model grouped by), drawn in plain SVG so no charting library is bundled.
// Above it, the totals for the whole range; below it, a one-sentence summary
// in words and the same numbers as a table, so nothing is shown by colour or
// shape alone.
//
// It only displays what the tool returned. It calls no tools: a different
// grouping or date range is a new question for the model, which calls
// get_sales_summary again, and the host passes the new result in.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../_shared/theme.css";
import "./sales-chart.css";
import { useWidget } from "../_shared/useWidget";

type Group = "month" | "product" | "customer";
type Row = Record<string, string | number | boolean | null>;

interface Summary {
  group_by: Group;
  rows: Row[];
  totals: { orders?: number; units_sold?: number; revenue?: number };
}

interface Bar {
  label: string;
  detail: string | null; // the category or the customer's city
  orders: number;
  units: number;
  revenue: number;
}

const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const whole = new Intl.NumberFormat();
const GROUP_NAMES: Record<Group, string> = { month: "month", product: "product", customer: "customer" };

const num = (value: unknown) => (typeof value === "number" ? value : Number(value) || 0);

// The tool's rows, whatever the grouping, as bars.
function toBars(summary: Summary): Bar[] {
  return summary.rows.map((row) => ({
    label: String(row[summary.group_by] ?? "?"),
    detail: summary.group_by === "product" ? String(row.category ?? "") : summary.group_by === "customer" ? String(row.city ?? "") : null,
    orders: num(row.orders),
    units: num(row.units_sold),
    revenue: num(row.revenue),
  }));
}

// A short sentence that says what the chart shows, for screen readers and
// for anyone who'd rather read than look.
function describe(summary: Summary, bars: Bar[]): string {
  const total = num(summary.totals.revenue);
  if (summary.group_by === "month") {
    const best = bars.reduce((a, b) => (b.revenue > a.revenue ? b : a));
    return (
      `Revenue for ${bars.length} month${bars.length === 1 ? "" : "s"}, from ${bars[0]!.label} to ${bars.at(-1)!.label}: ` +
      `${money.format(total)} in all. The best month was ${best.label}, with ${money.format(best.revenue)}.`
    );
  }
  const top = bars[0]!;
  const share = total > 0 ? Math.round((top.revenue / total) * 100) : 0;
  return (
    `The top ${bars.length} ${GROUP_NAMES[summary.group_by]}${bars.length === 1 ? "" : "s"} by revenue. ` +
    `${top.label} leads with ${money.format(top.revenue)}, ${share}% of all revenue (${money.format(total)}).`
  );
}

// Chart geometry, in SVG units (the SVG scales to the iframe's width).
const WIDTH = 640;
const LABEL_W = 170;
const VALUE_W = 90;
const ROW_H = 28;
const BAR_H = 18; // thin bars, never filling the row
const TOP = 4;

// A bar growing right from the baseline: square at the baseline, 4px
// rounded at the data end.
function barPath(x0: number, y: number, length: number, height: number): string {
  const r = Math.min(4, length / 2, height / 2);
  const x1 = x0 + length;
  return `M${x0},${y} H${x1 - r} Q${x1},${y} ${x1},${y + r} V${y + height - r} Q${x1},${y + height} ${x1 - r},${y + height} H${x0} Z`;
}

function shorten(text: string, max = 24): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function Chart({ bars, group }: { bars: Bar[]; group: Group }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(...bars.map((bar) => bar.revenue), 0) || 1;
  const plotW = WIDTH - LABEL_W - VALUE_W;
  const height = TOP * 2 + bars.length * ROW_H;
  const shown = hover === null ? null : bars[hover];

  return (
    <div className="chart">
      <svg viewBox={`0 0 ${WIDTH} ${height}`} role="img" aria-label={`Bar chart of revenue by ${group}`}>
        {/* the baseline every bar grows from */}
        <line className="baseline" x1={LABEL_W} x2={LABEL_W} y1={0} y2={height} />
        {bars.map((bar, index) => {
          const y = TOP + index * ROW_H;
          const length = Math.max((bar.revenue / max) * plotW, bar.revenue > 0 ? 2 : 0);
          return (
            <g
              key={`${bar.label}-${index}`}
              className={hover === index ? "row active" : "row"}
              tabIndex={0}
              aria-label={`${bar.label}: revenue ${money.format(bar.revenue)}, ${bar.orders} orders, ${bar.units} units`}
              onMouseEnter={() => setHover(index)}
              onMouseLeave={() => setHover(null)}
              onFocus={() => setHover(index)}
              onBlur={() => setHover(null)}
            >
              {/* the whole row is the hover target, bigger than the bar */}
              <rect className="hit" x={0} y={y} width={WIDTH} height={ROW_H} />
              <text className="label" x={LABEL_W - 8} y={y + ROW_H / 2} textAnchor="end" dominantBaseline="central">
                {shorten(bar.label)}
              </text>
              <path className="bar" d={barPath(LABEL_W, y + (ROW_H - BAR_H) / 2, length, BAR_H)} />
              <text className="value" x={LABEL_W + length + 6} y={y + ROW_H / 2} dominantBaseline="central">
                {money.format(bar.revenue)}
              </text>
            </g>
          );
        })}
      </svg>
      <p className="tooltip" aria-live="polite">
        {shown ? (
          <>
            <strong>{shown.label}</strong>
            {shown.detail ? ` (${shown.detail})` : ""}: revenue {money.format(shown.revenue)}, {whole.format(shown.orders)}{" "}
            orders, {whole.format(shown.units)} units
          </>
        ) : (
          <span className="muted">Point at a bar, or tab to it, for its orders and units.</span>
        )}
      </p>
    </div>
  );
}

function SalesChart() {
  const { connected, error, result } = useWidget<Summary>("SalesChart");

  if (error) return <p className="widget error">Couldn't connect to the chat: {error.message}</p>;
  if (!connected || !result) return <p className="widget muted">Loading the sales summary…</p>;
  if (result.isError || !result.data) return <p className="widget error">{result.text || "get_sales_summary failed."}</p>;

  const summary = result.data;
  const bars = toBars(summary);
  // No rows: the tool's own text says why (no data yet, or a narrow range).
  if (bars.length === 0) return <p className="widget muted">{result.text || "No sales."}</p>;
  const group = summary.group_by;

  return (
    <div className="widget">
      <h1>Revenue by {GROUP_NAMES[group]}</h1>
      <dl className="totals">
        <div>
          <dt>Revenue</dt>
          <dd>{money.format(num(summary.totals.revenue))}</dd>
        </div>
        <div>
          <dt>Orders</dt>
          <dd>{whole.format(num(summary.totals.orders))}</dd>
        </div>
        <div>
          <dt>Units sold</dt>
          <dd>{whole.format(num(summary.totals.units_sold))}</dd>
        </div>
      </dl>
      <Chart bars={bars} group={group} />
      <p className="summary">{describe(summary, bars)}</p>
      <details>
        <summary>Show as a table</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">{GROUP_NAMES[group][0]!.toUpperCase() + GROUP_NAMES[group].slice(1)}</th>
              <th scope="col" className="numeric">Orders</th>
              <th scope="col" className="numeric">Units</th>
              <th scope="col" className="numeric">Revenue</th>
            </tr>
          </thead>
          <tbody>
            {bars.map((bar, index) => (
              <tr key={`${bar.label}-${index}`}>
                <th scope="row">
                  {bar.label}
                  {bar.detail ? <span className="muted"> · {bar.detail}</span> : null}
                </th>
                <td className="numeric">{whole.format(bar.orders)}</td>
                <td className="numeric">{whole.format(bar.units)}</td>
                <td className="numeric">{money.format(bar.revenue)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
