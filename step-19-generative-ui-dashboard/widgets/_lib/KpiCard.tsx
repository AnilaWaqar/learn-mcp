// KPI card: one headline number, what it is, and how it changed against the
// previous period. KpiRow lays several out side by side.
//
// The change is said in words ("up 12.5% on the previous period") as well as
// coloured, so it doesn't rely on colour alone.
import { Panel, type PanelProps } from "./Panel";

export interface Kpi {
  label: string; // "Revenue"
  value: string; // already formatted: "PKR 12,400.00"
  change?: number | null; // percent against the previous period; null when there's nothing to compare
  changeLabel?: string; // what the change is against; default "the previous period"
}

export function KpiCard({ label, value, change, changeLabel = "the previous period" }: Kpi) {
  const direction = change === null || change === undefined ? null : change > 0.05 ? "up" : change < -0.05 ? "down" : "flat";
  return (
    <div className="w-kpi">
      <dt>{label}</dt>
      <dd className="w-kpi-value">{value}</dd>
      {direction ? (
        <dd className={`w-kpi-change ${direction}`}>
          <span aria-hidden="true">{direction === "up" ? "▲ " : direction === "down" ? "▼ " : "■ "}</span>
          {direction === "flat" ? "about the same as" : `${direction} ${Math.abs(change!).toFixed(1)}% on`} {changeLabel}
        </dd>
      ) : null}
    </div>
  );
}

export function KpiRow({ title, caption, items }: PanelProps & { items: Kpi[] }) {
  return (
    <Panel title={title} caption={caption}>
      <dl className="w-kpis">
        {items.map((item) => (
          <KpiCard key={item.label} {...item} />
        ))}
      </dl>
    </Panel>
  );
}
