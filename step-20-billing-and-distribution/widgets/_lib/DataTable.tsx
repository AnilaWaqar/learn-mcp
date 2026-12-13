// Table: rows of records, optionally sortable by clicking a column heading,
// with an optional footer (a "Load more" button, a note).
//
// Sorting only reorders what is already loaded; it never asks the server for
// anything. The first column is the row's header, for screen readers.
import { useMemo, useState, type ReactNode } from "react";
import { Panel, type PanelProps } from "./Panel";

export interface Column<R> {
  key: keyof R & string;
  label: string;
  numeric?: boolean;
  // How to show the value; default: as text.
  format?: (row: R) => ReactNode;
}

export interface DataTableProps<R> extends PanelProps {
  columns: Column<R>[];
  rows: R[];
  rowKey: (row: R, index: number) => string;
  sortable?: boolean;
  footer?: ReactNode;
  empty?: string;
}

function compare(x: unknown, y: unknown): number {
  return typeof x === "number" && typeof y === "number" ? x - y : String(x ?? "").localeCompare(String(y ?? ""));
}

export function DataTable<R>({
  title,
  caption,
  columns,
  rows,
  rowKey,
  sortable = false,
  footer,
  empty = "Nothing to show.",
}: DataTableProps<R>) {
  const [sort, setSort] = useState<{ key: keyof R & string; ascending: boolean } | null>(null);

  const shown = useMemo(() => {
    if (!sort) return rows;
    const sorted = [...rows].sort((a, b) => compare(a[sort.key], b[sort.key]));
    return sort.ascending ? sorted : sorted.reverse();
  }, [rows, sort]);

  function sortBy(key: keyof R & string) {
    setSort((current) => (current?.key === key ? { key, ascending: !current.ascending } : { key, ascending: true }));
  }

  const cell = (column: Column<R>, row: R) => (column.format ? column.format(row) : String(row[column.key] ?? ""));

  return (
    <Panel title={title} className="w-table">
      {rows.length === 0 ? (
        <p className="muted">{empty}</p>
      ) : (
        <div className="w-scroll">
          <table>
            {caption ? <caption>{caption}</caption> : null}
            <thead>
              <tr>
                {columns.map((column) => (
                  <th
                    key={column.key}
                    scope="col"
                    className={column.numeric ? "numeric" : undefined}
                    aria-sort={sortable ? (sort?.key === column.key ? (sort.ascending ? "ascending" : "descending") : "none") : undefined}
                  >
                    {sortable ? (
                      <button type="button" className="w-sort" onClick={() => sortBy(column.key)}>
                        {column.label}
                        <span aria-hidden="true">{sort?.key === column.key ? (sort.ascending ? " ▲" : " ▼") : ""}</span>
                      </button>
                    ) : (
                      column.label
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((row, index) => (
                <tr key={rowKey(row, index)}>
                  {columns.map((column, at) =>
                    at === 0 ? (
                      <th key={column.key} scope="row" className={column.numeric ? "numeric" : undefined}>
                        {cell(column, row)}
                      </th>
                    ) : (
                      <td key={column.key} className={column.numeric ? "numeric" : undefined}>
                        {cell(column, row)}
                      </td>
                    ),
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {footer ? <div className="w-footer">{footer}</div> : null}
    </Panel>
  );
}
