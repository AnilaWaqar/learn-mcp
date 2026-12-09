// TaskStatus: the screen for get_report_status (MCP Apps, step 14 prompt 5).
//
// A year-end sales report is long-running work (a Workflow run, exposed as an
// MCP task). Claude and ChatGPT don't follow MCP tasks yet, but they do show
// MCP Apps widgets, so this screen follows the report itself: while the
// report is building it calls get_report_status again THROUGH THE HOST
// (app.callServerTool) every few seconds, the same tool and the same checks
// as when the model calls it, and shows the progress the run writes ("page 2
// of about 4"). Once the report is saved it shows the finished report: the
// totals, revenue by month and the top products and customers.
//
// It only displays: it never holds a token or talks to the database, and it
// changes nothing (approving or cancelling stays with the model and the user).
import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "../_shared/theme.css";
import "./task-status.css";
import { callTool, useWidget } from "../_shared/useWidget";

type ReportStatus =
  | "building"
  | "waiting_for_year_end"
  | "awaiting_confirmation"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "expired"
  | "failed"
  | "cancelled";

interface Summary {
  currency: string;
  revenue: number;
  orders: number;
  units: number;
  best_month: { month: string; revenue: number } | null;
  top_products: { name: string; units: number; revenue: number }[];
  top_customers: { name: string; orders: number; revenue: number }[];
  months?: { label: string; orders: number; revenue: number }[];
}

interface Status {
  report_id: string;
  year: number;
  years?: number;
  planned_orders?: number | null;
  status: ReportStatus;
  current_step: string;
  run_status: string;
  finished: boolean;
  error: string | null;
  summary: Summary | null;
}

// How often, and for how long, the screen asks again while the report builds.
// A report reads a year in seconds to a minute; ten minutes is plenty, and a
// "Check again" button covers anything slower.
const POLL_MS = 5000;
const MAX_POLLS = 120;

const LABELS: Record<ReportStatus, string> = {
  building: "Building",
  waiting_for_year_end: "Waiting for the year to end",
  awaiting_confirmation: "Waiting for your confirmation",
  awaiting_approval: "Waiting for approval",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};
const ENDED: ReportStatus[] = ["refused", "expired", "failed", "cancelled"];

// The stages a report goes through, for the step list.
const STAGES = ["Started", "Counted the orders", "Read the orders", "Saved", "Approved and published"];

const whole = new Intl.NumberFormat();
const money = (value: number, currency: string) =>
  `${currency} ${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// "reading orders, page 2 of about 4" → 2 and 4, from the progress line the run writes.
function pageProgress(step: string): { page: number; of: number } | null {
  const match = /page (\d+) of about (\d+)/.exec(step);
  return match ? { page: Number(match[1]), of: Math.max(Number(match[1]), Number(match[2])) } : null;
}

// How many of the STAGES are done.
function stagesDone(status: Status): number {
  if (status.status === "published") return 5;
  if (status.status === "awaiting_approval") return 4;
  if (pageProgress(status.current_step)) return 2;
  if (status.planned_orders !== null && status.planned_orders !== undefined) return 2;
  return 1;
}

// A run that stopped before saving: the row still says "building".
const stopped = (status: Status) => status.status === "building" && (status.run_status === "errored" || status.run_status === "terminated");
const stillBuilding = (status: Status) => status.status === "building" && !stopped(status);

function yearsLabel(status: Status): string {
  const years = status.years ?? 1;
  return years > 1 ? `${status.year} to ${status.year + years - 1}` : String(status.year);
}

function TaskStatus() {
  const { app, connected, error, result } = useWidget<Status>("TaskStatus");
  const [status, setStatus] = useState<Status | null>(null);
  const [polls, setPolls] = useState(0);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // A new tool result (the model called get_report_status) starts over.
  useEffect(() => {
    if (result?.data) {
      setStatus(result.data);
      setPolls(0);
      setCheckError(null);
    }
  }, [result]);

  async function check() {
    if (!app || !status) return;
    setChecking(true);
    try {
      const next = await callTool<Status>(app, "get_report_status", { report_id: status.report_id });
      if (next.isError || !next.data) setCheckError(next.text || "Couldn't check the report.");
      else {
        setStatus(next.data);
        setCheckError(null);
      }
    } catch (failure) {
      setCheckError(failure instanceof Error ? failure.message : "Couldn't check the report.");
    } finally {
      setChecking(false);
    }
  }

  // While it builds, ask again every few seconds, up to MAX_POLLS times.
  useEffect(() => {
    if (!status || !stillBuilding(status) || polls >= MAX_POLLS || checkError) return;
    timer.current = setTimeout(() => {
      setPolls((count) => count + 1);
      void check();
    }, POLL_MS);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
    // check reads the latest status through its closure on each render.
  }, [status, polls, checkError]);

  if (error) return <p className="widget error">Couldn't connect to the chat: {error.message}</p>;
  if (!connected || !result) return <p className="widget muted">Loading the report…</p>;
  if (result.isError || !status) return <p className="widget error">{result.text || "get_report_status failed."}</p>;

  const ended = ENDED.includes(status.status) || stopped(status);
  const pages = pageProgress(status.current_step);
  const done = stagesDone(status);
  const percent = status.status === "published" || status.status === "awaiting_approval" ? 100 : pages ? Math.round((pages.page / pages.of) * 100) : done * 15;

  return (
    <div className="widget">
      <header className="head">
        <h1>Sales report {yearsLabel(status)}</h1>
        <span className={`badge ${ended ? "bad" : status.status === "published" ? "good" : ""}`}>
          {stopped(status) ? "Stopped" : LABELS[status.status]}
        </span>
      </header>

      {!ended && status.status !== "published" ? (
        <section aria-label="Progress">
          <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label="Report progress">
            <div className="fill" style={{ width: `${percent}%` }} />
          </div>
          <p className="step">
            {status.current_step}
            {status.planned_orders !== null && status.planned_orders !== undefined ? ` · ${whole.format(status.planned_orders)} orders` : ""}
          </p>
          <ol className="stages">
            {STAGES.map((stage, index) => (
              <li key={stage} className={index < done ? "done" : index === done ? "current" : ""}>
                {stage}
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {ended ? <p className="error" role="alert">{status.error ?? LABELS[status.status]}</p> : null}
      {status.status === "awaiting_confirmation" ? (
        <p className="muted">It covers more than one year, so it waits for whoever started it to confirm its size.</p>
      ) : null}
      {status.status === "waiting_for_year_end" ? <p className="muted">It will be built on 1 January, once the year has ended.</p> : null}
      {status.status === "awaiting_approval" ? <p className="muted">Built and saved. A company admin approves it before it's published.</p> : null}

      {status.summary ? <Report summary={status.summary} /> : null}

      <div className="footer">
        {stillBuilding(status) && polls < MAX_POLLS && !checkError ? (
          <span className="muted">Updating by itself…</span>
        ) : !ended && status.status !== "published" ? (
          <button type="button" onClick={() => void check()} disabled={checking}>
            {checking ? "Checking…" : "Check again"}
          </button>
        ) : null}
        {checkError ? (
          <span className="error" role="alert">
            {checkError}
          </span>
        ) : null}
      </div>
    </div>
  );
}

// The finished report: totals, revenue by month, and the top lists. The
// months are also given as a sentence, so nothing is shown by the bars alone.
function Report({ summary }: { summary: Summary }) {
  const months = summary.months ?? [];
  const top = Math.max(1, ...months.map((month) => month.revenue));
  return (
    <section aria-label="The report">
      <dl className="totals">
        <div>
          <dt>Revenue</dt>
          <dd>{money(summary.revenue, summary.currency)}</dd>
        </div>
        <div>
          <dt>Orders</dt>
          <dd>{whole.format(summary.orders)}</dd>
        </div>
        <div>
          <dt>Units</dt>
          <dd>{whole.format(summary.units)}</dd>
        </div>
        {summary.best_month ? (
          <div>
            <dt>Best month</dt>
            <dd>{summary.best_month.month}</dd>
          </div>
        ) : null}
      </dl>

      {months.length > 0 ? (
        <figure className="months">
          <div className="columns" aria-hidden="true">
            {months.map((month) => (
              <div key={month.label} className="column" title={`${month.label}: ${money(month.revenue, summary.currency)}`}>
                <div className="col-fill" style={{ height: `${Math.round((month.revenue / top) * 100)}%` }} />
              </div>
            ))}
          </div>
          <figcaption className="muted">
            Revenue by month, {months[0]!.label} to {months.at(-1)!.label}
            {summary.best_month ? `; best: ${summary.best_month.month}, ${money(summary.best_month.revenue, summary.currency)}.` : "."}
          </figcaption>
        </figure>
      ) : null}

      <div className="lists">
        <Ranking title="Top products" rows={summary.top_products.map((p) => [p.name, `${whole.format(p.units)} units`, money(p.revenue, summary.currency)])} />
        <Ranking title="Top customers" rows={summary.top_customers.map((c) => [c.name, `${whole.format(c.orders)} orders`, money(c.revenue, summary.currency)])} />
      </div>
    </section>
  );
}

function Ranking({ title, rows }: { title: string; rows: [string, string, string][] }) {
  if (rows.length === 0) return null;
  return (
    <table>
      <caption>{title}</caption>
      <tbody>
        {rows.map(([name, count, revenue]) => (
          <tr key={name}>
            <th scope="row">{name}</th>
            <td className="numeric muted">{count}</td>
            <td className="numeric">{revenue}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
