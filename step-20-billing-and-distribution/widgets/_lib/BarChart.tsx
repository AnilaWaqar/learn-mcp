// Chart: horizontal bars, one per month, product or customer, drawn in plain
// SVG so no charting library is bundled. Bars marked `estimate` (a forecast)
// are drawn pale with a dashed outline and say "est." in their label (no SVG
// pattern ids, which would clash when the dashboard shows two charts), so a
// guess never looks
// like a fact. The same numbers are always available as a table below.
import { useState } from "react";
import { shorten } from "./format";
import { Panel, type PanelProps } from "./Panel";

export interface Bar {
  label: string;
  value: number;
  detail?: string | null; // e.g. a product's category or a customer's city
  estimate?: boolean;
  // Extra columns for the table and the tooltip, already formatted:
  // [{ label: "Orders", value: "12" }].
  extras?: { label: string; value: string }[];
}

export interface BarChartProps extends PanelProps {
  bars: Bar[];
  valueLabel: string; // "Revenue"
  format: (value: number) => string;
  groupLabel: string; // "Month", the table's first column
}

// Chart geometry, in SVG units (the SVG scales to the iframe's width).
const WIDTH = 640;
const LABEL_W = 170;
const VALUE_W = 110;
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

export function BarChart({ title, caption, bars, valueLabel, format, groupLabel }: BarChartProps) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(...bars.map((bar) => bar.value), 0) || 1;
  const plotW = WIDTH - LABEL_W - VALUE_W;
  const height = TOP * 2 + bars.length * ROW_H;
  const shown = hover === null ? null : bars[hover];
  const extraLabels = bars[0]?.extras?.map((extra) => extra.label) ?? [];
  const describe = (bar: Bar) =>
    [
      `${valueLabel.toLowerCase()} ${format(bar.value)}`,
      ...(bar.extras ?? []).map((extra) => `${extra.label.toLowerCase()} ${extra.value}`),
    ].join(", ");

  return (
    <Panel title={title} caption={caption} className="w-chart">
      <svg
        viewBox={`0 0 ${WIDTH} ${height}`}
        role="img"
        aria-label={`Bar chart of ${valueLabel.toLowerCase()} by ${groupLabel.toLowerCase()}`}
      >
        {/* the baseline every bar grows from */}
        <line className="w-baseline" x1={LABEL_W} x2={LABEL_W} y1={0} y2={height} />
        {bars.map((bar, index) => {
          const y = TOP + index * ROW_H;
          const length = Math.max((bar.value / max) * plotW, bar.value > 0 ? 2 : 0);
          return (
            <g
              key={`${bar.label}-${index}`}
              className={hover === index ? "w-row active" : "w-row"}
              tabIndex={0}
              aria-label={`${bar.label}${bar.estimate ? " (estimate)" : ""}: ${describe(bar)}`}
              onMouseEnter={() => setHover(index)}
              onMouseLeave={() => setHover(null)}
              onFocus={() => setHover(index)}
              onBlur={() => setHover(null)}
            >
              {/* the whole row is the hover target, bigger than the bar */}
              <rect className="w-hit" x={0} y={y} width={WIDTH} height={ROW_H} />
              <text className="w-label" x={LABEL_W - 8} y={y + ROW_H / 2} textAnchor="end" dominantBaseline="central">
                {shorten(bar.estimate ? `${bar.label} (est.)` : bar.label)}
              </text>
              <path className={bar.estimate ? "w-bar estimate" : "w-bar"} d={barPath(LABEL_W, y + (ROW_H - BAR_H) / 2, length, BAR_H)} />
              <text className="w-value" x={LABEL_W + length + 6} y={y + ROW_H / 2} dominantBaseline="central">
                {format(bar.value)}
              </text>
            </g>
          );
        })}
      </svg>
      <p className="w-tooltip" aria-live="polite">
        {shown ? (
          <>
            <strong>{shown.label}</strong>
            {shown.estimate ? " (estimate)" : ""}
            {shown.detail ? ` (${shown.detail})` : ""}: {describe(shown)}
          </>
        ) : (
          <span className="muted">Point at a bar, or tab to it, for its numbers.</span>
        )}
      </p>
      <details>
        <summary>Show as a table</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">{groupLabel}</th>
              {extraLabels.map((label) => (
                <th key={label} scope="col" className="numeric">
                  {label}
                </th>
              ))}
              <th scope="col" className="numeric">
                {valueLabel}
              </th>
            </tr>
          </thead>
          <tbody>
            {bars.map((bar, index) => (
              <tr key={`${bar.label}-${index}`}>
                <th scope="row">
                  {bar.label}
                  {bar.estimate ? <span className="muted"> · estimate</span> : null}
                  {bar.detail ? <span className="muted"> · {bar.detail}</span> : null}
                </th>
                {(bar.extras ?? []).map((extra) => (
                  <td key={extra.label} className="numeric">
                    {extra.value}
                  </td>
                ))}
                <td className="numeric">{format(bar.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </Panel>
  );
}
