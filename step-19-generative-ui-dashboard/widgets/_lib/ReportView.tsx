// Report: a long-running job's status (a badge in words, a progress bar and
// the stages it goes through) and, once it's finished, the result: headline
// numbers, a small column chart of a series and one or more ranked lists.
//
// It only displays. Polling for progress belongs to the widget that uses it,
// which calls its tool again through the host.
import type { ReactNode } from "react";
import { DataTable } from "./DataTable";
import { KpiCard, type Kpi } from "./KpiCard";
import { Panel, type PanelProps } from "./Panel";

export interface ReportProgress {
  percent: number;
  step: string;
  stages: string[];
  done: number; // how many stages are finished
}

export interface Ranking {
  title: string;
  rows: { name: string; count: string; value: string }[];
}

export interface ReportViewProps extends PanelProps {
  badge: { label: string; tone?: "good" | "bad" };
  progress?: ReportProgress | null;
  notes?: ReactNode;
  totals?: Kpi[];
  series?: { label: string; value: number; text: string }[]; // e.g. revenue by month
  seriesCaption?: string;
  rankings?: Ranking[];
  footer?: ReactNode;
}

export function ReportView({ title, caption, badge, progress, notes, totals, series, seriesCaption, rankings, footer }: ReportViewProps) {
  const top = Math.max(1, ...(series ?? []).map((point) => point.value));
  return (
    <Panel caption={caption} className="w-report">
      <header className="w-report-head">
        {title ? <h2 className="w-title">{title}</h2> : null}
        <span className={`w-badge ${badge.tone ?? ""}`}>{badge.label}</span>
      </header>

      {progress ? (
        <section aria-label="Progress">
          <div
            className="w-progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress.percent}
            aria-label="Progress"
          >
            <div className="w-progress-fill" style={{ width: `${progress.percent}%` }} />
          </div>
          <p className="w-step">{progress.step}</p>
          <ol className="w-stages">
            {progress.stages.map((stage, index) => (
              <li key={stage} className={index < progress.done ? "done" : index === progress.done ? "current" : ""}>
                {stage}
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {notes}

      {totals && totals.length > 0 ? (
        <dl className="w-kpis">
          {totals.map((item) => (
            <KpiCard key={item.label} {...item} />
          ))}
        </dl>
      ) : null}

      {series && series.length > 0 ? (
        <figure className="w-columns-figure">
          {/* The columns are decoration; the caption says the same in words. */}
          <div className="w-columns" aria-hidden="true">
            {series.map((point) => (
              <div key={point.label} className="w-column" title={`${point.label}: ${point.text}`}>
                <div className="w-column-fill" style={{ height: `${Math.round((point.value / top) * 100)}%` }} />
              </div>
            ))}
          </div>
          {seriesCaption ? <figcaption className="muted">{seriesCaption}</figcaption> : null}
        </figure>
      ) : null}

      {rankings && rankings.some((ranking) => ranking.rows.length > 0) ? (
        <div className="w-lists">
          {rankings
            .filter((ranking) => ranking.rows.length > 0)
            .map((ranking) => (
              <DataTable
                key={ranking.title}
                caption={ranking.title}
                columns={[
                  { key: "name", label: "Name" },
                  { key: "count", label: "Count", numeric: true },
                  { key: "value", label: "Revenue", numeric: true },
                ]}
                rows={ranking.rows}
                rowKey={(row) => row.name}
              />
            ))}
        </div>
      ) : null}

      {footer ? <div className="w-footer">{footer}</div> : null}
    </Panel>
  );
}
