// Dashboard: the screen for show_dashboard (MCP Apps, step 19).
//
// The model chose 1 to 4 panels; the server filled them for the signed-in
// company. This screen draws each panel kind with a part from the widget
// library, in the order the model asked for, and nothing else: a kind it
// doesn't know is skipped with a note, never guessed at.
//
// The period buttons ask the server again through the host
// (callServerTool, with the user's own token, so the same tenant checks
// apply), with the same panels and the new period. Then
// updateModelContext tells the model which period the user is now looking
// at, so a follow-up question ("and the top customers?") uses it.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../_shared/theme.css";
import { callTool, useWidget, type ToolResult } from "../_shared/useWidget";
import {
  BarChart,
  DataTable,
  Empty,
  Failed,
  KpiRow,
  Loading,
  ReportView,
  formatMoney,
  percentChange,
  whole,
  type Kpi,
} from "../_lib";

// The shape show_dashboard returns (src/dashboard.ts, dashboardOutput).
interface Totals {
  revenue: number;
  orders: number;
  units: number;
  average_order: number;
}
type Panel =
  | { kind: "kpis"; title: string; current: Totals; previous: Totals; previous_label: string }
  | { kind: "trend"; title: string; months: { month: string; revenue: number; orders: number }[] }
  | { kind: "ranking"; title: string; by: "product" | "customer"; rows: { name: string; revenue: number; orders: number; units: number }[] }
  | {
      kind: "orders";
      title: string;
      orders: { order_id: string; order_date: string; customer: string; products: string; total: number }[];
      more: boolean;
    }
  | { kind: "forecast"; title: string; history: { month: string; revenue: number }[]; forecast: { month: string; revenue: number }[]; note: string | null }
  | { kind: "draft"; title: string; customer: string | null; lines: { product: string; quantity: number }[]; last_submitted_order: string | null; note: string | null }
  | {
      kind: "imports";
      title: string;
      imports: { import_id: string; started: string; status: string; total_rows: number; done: number; failed: number }[];
    }
  | { kind: "reports"; title: string; reports: { report_id: string; years: string; status: string; current_step: string; started: string }[] };

interface Dashboard {
  title: string;
  period: { label: string; from: string; to: string; previous_label: string };
  currency: string | null;
  panels: Panel[];
}

const PERIODS = [
  ["this_month", "This month"],
  ["last_month", "Last month"],
  ["this_quarter", "This quarter"],
  ["last_quarter", "Last quarter"],
  ["this_year", "This year"],
  ["last_year", "Last year"],
] as const;

const REPORT_TONES: Record<string, "good" | "bad" | undefined> = { published: "good", refused: "bad", expired: "bad", failed: "bad", cancelled: "bad" };

function PanelView({ panel, currency }: { panel: Panel; currency: string | null }) {
  const money = (value: number) => formatMoney(value, currency);
  switch (panel.kind) {
    case "kpis": {
      const against = panel.previous_label;
      const items: Kpi[] = [
        { label: "Revenue", value: money(panel.current.revenue), change: percentChange(panel.current.revenue, panel.previous.revenue), changeLabel: against },
        { label: "Orders", value: whole.format(panel.current.orders), change: percentChange(panel.current.orders, panel.previous.orders), changeLabel: against },
        { label: "Units", value: whole.format(panel.current.units), change: percentChange(panel.current.units, panel.previous.units), changeLabel: against },
        {
          label: "Average order",
          value: money(panel.current.average_order),
          change: percentChange(panel.current.average_order, panel.previous.average_order),
          changeLabel: against,
        },
      ];
      return <KpiRow title={panel.title} items={items} />;
    }
    case "trend":
      return panel.months.length === 0 ? (
        <Empty message={`${panel.title}: no sales in this period.`} />
      ) : (
        <BarChart
          title={panel.title}
          bars={panel.months.map((m) => ({ label: m.month, value: m.revenue, extras: [{ label: "Orders", value: whole.format(m.orders) }] }))}
          valueLabel="Revenue"
          groupLabel="Month"
          format={money}
        />
      );
    case "ranking":
      return panel.rows.length === 0 ? (
        <Empty message={`${panel.title}: no sales in this period.`} />
      ) : (
        <BarChart
          title={panel.title}
          bars={panel.rows.map((r) => ({
            label: r.name,
            value: r.revenue,
            extras: [
              { label: "Orders", value: whole.format(r.orders) },
              { label: "Units", value: whole.format(r.units) },
            ],
          }))}
          valueLabel="Revenue"
          groupLabel={panel.by === "product" ? "Product" : "Customer"}
          format={money}
        />
      );
    case "orders":
      return (
        <DataTable
          title={panel.title}
          columns={[
            { key: "order_id", label: "Order" },
            { key: "order_date", label: "Date" },
            { key: "customer", label: "Customer" },
            { key: "products", label: "Products" },
            { key: "total", label: "Total", numeric: true, format: (o) => money(o.total) },
          ]}
          rows={panel.orders}
          rowKey={(o) => o.order_id}
          sortable
          empty="No orders in this period."
          footer={panel.more ? <span className="muted">More orders in this period: ask to list them.</span> : undefined}
        />
      );
    case "forecast":
      return panel.note ? (
        <Empty message={`${panel.title}: ${panel.note}`} />
      ) : (
        <BarChart
          title={panel.title}
          bars={[
            ...panel.history.map((m) => ({ label: m.month, value: m.revenue })),
            ...panel.forecast.map((m) => ({ label: m.month, value: m.revenue, estimate: true })),
          ]}
          valueLabel="Revenue"
          groupLabel="Month"
          format={money}
          caption="Pale bars marked est. are an ESTIMATE from a straight-line trend, not sales."
        />
      );
    case "draft":
      return (
        <DataTable
          title={panel.customer ? `${panel.title} for ${panel.customer}` : panel.title}
          columns={[
            { key: "product", label: "Product" },
            { key: "quantity", label: "Quantity", numeric: true },
          ]}
          rows={panel.lines}
          rowKey={(line) => line.product}
          empty={
            panel.note ??
            (panel.last_submitted_order ? `Your draft is empty. The last one became order ${panel.last_submitted_order}.` : "Your draft is empty.")
          }
        />
      );
    case "imports":
      return (
        <DataTable
          title={panel.title}
          columns={[
            { key: "started", label: "Started" },
            { key: "status", label: "Status" },
            { key: "total_rows", label: "Rows", numeric: true },
            { key: "done", label: "Done", numeric: true },
            { key: "failed", label: "Failed", numeric: true },
          ]}
          rows={panel.imports}
          rowKey={(i) => i.import_id}
          empty="You haven't imported any orders."
        />
      );
    case "reports":
      return panel.reports.length === 0 ? (
        <Empty message={`${panel.title}: no sales reports yet.`} />
      ) : (
        <ReportView
          title={panel.title}
          badge={{ label: `${panel.reports.length} latest`, tone: undefined }}
          rankings={[
            {
              title: "Reports",
              rows: panel.reports.map((r) => ({ name: `${r.years} (${r.started})`, count: r.status, value: r.current_step })),
            },
          ]}
          notes={
            panel.reports.some((r) => REPORT_TONES[r.status] === "bad") ? (
              <p className="muted">Some reports ended without publishing: ask for a report's status to see why.</p>
            ) : null
          }
        />
      );
    default:
      // A panel kind this screen doesn't know (a newer server): say so, don't guess.
      return <p className="muted">This panel can't be shown here; its numbers are in the chat's text answer.</p>;
  }
}

function DashboardScreen() {
  const { app, connected, error, result, input } = useWidget<Dashboard>("Dashboard");
  // After a period switch, the newer result replaces the one the host sent.
  const [switched, setSwitched] = useState<{ result: ToolResult<Dashboard>; period: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);

  if (error) return <Failed message={`Couldn't connect to the chat: ${error.message}`} />;
  if (!connected || !result) return <Loading what="the dashboard" />;
  const shown = switched?.result ?? result;
  if (shown.isError || !shown.data) return <Failed message={shown.text || "show_dashboard failed."} />;
  const dashboard = shown.data;
  const activePeriod = switched?.period ?? (typeof input.period === "string" ? input.period : "this_month");

  async function switchTo(period: string) {
    if (!app || busy) return;
    setBusy(period);
    setSwitchError(null);
    try {
      // The same panels and title the model chose; only the period changes.
      const next = await callTool<Dashboard>(app, "show_dashboard", { title: input.title, panels: input.panels, period });
      if (next.isError || !next.data) throw new Error(next.text || "show_dashboard failed.");
      setSwitched({ result: next, period });
      const p = next.data.period;
      // Best effort: a host that doesn't take model context still shows the
      // new period; the model just won't know the user switched.
      try {
        await app.updateModelContext({
          content: [
            {
              type: "text",
              text: `The user switched the dashboard "${next.data.title}" to ${p.label} (${p.from} to ${p.to}). Use this period for follow-up questions unless they name another.`,
            },
          ],
        });
      } catch {
        // ignored on purpose: the screen is already right
      }
    } catch (failure) {
      setSwitchError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="widget w-dash">
      <header className="w-dash-head">
        <div>
          <h1>{dashboard.title}</h1>
          <p className="muted" style={{ margin: 0 }}>
            {dashboard.period.label} ({dashboard.period.from} to {dashboard.period.to})
          </p>
        </div>
        <div className="w-periods" role="group" aria-label="Period">
          {PERIODS.map(([value, label]) => (
            <button key={value} type="button" aria-pressed={activePeriod === value} disabled={busy !== null} onClick={() => void switchTo(value)}>
              {busy === value ? "Loading…" : label}
            </button>
          ))}
        </div>
      </header>
      {switchError ? (
        <p className="error" role="alert">
          {switchError}
        </p>
      ) : null}
      {dashboard.panels.map((panel, index) => (
        <PanelView key={`${panel.kind}-${index}`} panel={panel} currency={dashboard.currency} />
      ))}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <DashboardScreen />
  </StrictMode>,
);
