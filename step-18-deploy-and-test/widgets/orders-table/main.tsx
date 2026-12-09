// OrdersTable: the screen for list_orders (MCP Apps).
//
// Shows the page of orders the tool returned as a real table the user can
// sort, and a "Load more" button that asks for the next page by calling
// list_orders again THROUGH THE HOST (app.callServerTool), with the same
// filters the model used and the page's nextCursor. That call reaches /mcp
// with the signed-in user's own token, so the server checks the company
// again, and the cursor (sealed to this user and company) still fits.
//
// It only displays: it never holds a token or talks to the database.
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../_shared/theme.css";
import "./orders-table.css";
import { callTool, useWidget } from "../_shared/useWidget";

interface Order {
  order_id: string;
  order_date: string;
  customer: string;
  email?: string;
  products: string; // "2 x Desk lamp, 1 x Notebook A5"
  lines: number;
  total: number;
}

interface OrdersPage {
  orders: Order[];
  nextCursor: string | null;
}

type SortKey = "order_id" | "order_date" | "customer" | "products" | "lines" | "total";

const COLUMNS: { key: SortKey; label: string; numeric?: boolean }[] = [
  { key: "order_id", label: "Order" },
  { key: "order_date", label: "Date" },
  { key: "customer", label: "Customer" },
  { key: "products", label: "Products" },
  { key: "lines", label: "Lines", numeric: true },
  { key: "total", label: "Total", numeric: true },
];

const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function compare(a: Order, b: Order, key: SortKey): number {
  const x = a[key];
  const y = b[key];
  return typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
}

function OrdersTable() {
  const { app, connected, error, result, input } = useWidget<OrdersPage>("OrdersTable");
  const [orders, setOrders] = useState<Order[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // The tool returns newest first; sorting is only a view of what's loaded.
  const [sort, setSort] = useState<{ key: SortKey; ascending: boolean } | null>(null);

  // A new tool result (the model called list_orders again) starts over.
  useEffect(() => {
    if (result?.data) {
      setOrders(result.data.orders);
      setCursor(result.data.nextCursor);
      setLoadError(null);
    }
  }, [result]);

  const shown = useMemo(() => {
    if (!sort) return orders;
    const sorted = [...orders].sort((a, b) => compare(a, b, sort.key));
    return sort.ascending ? sorted : sorted.reverse();
  }, [orders, sort]);

  const total = orders.reduce((sum, order) => sum + order.total, 0);

  async function loadMore() {
    if (!app || !cursor) return;
    setLoading(true);
    setLoadError(null);
    try {
      // Same filters as the model's call, plus the cursor for the next page.
      const next = await callTool<OrdersPage>(app, "list_orders", { ...input, cursor });
      if (next.isError || !next.data) {
        setLoadError(next.text || "Couldn't load more orders.");
      } else {
        setOrders((current) => [...current, ...next.data!.orders]);
        setCursor(next.data.nextCursor);
      }
    } catch (failure) {
      setLoadError(failure instanceof Error ? failure.message : "Couldn't load more orders.");
    } finally {
      setLoading(false);
    }
  }

  function sortBy(key: SortKey) {
    setSort((current) => (current?.key === key ? { key, ascending: !current.ascending } : { key, ascending: true }));
  }

  if (error) return <p className="widget error">Couldn't connect to the chat: {error.message}</p>;
  if (!connected || !result) return <p className="widget muted">Loading orders…</p>;
  if (result.isError || !result.data) return <p className="widget error">{result.text || "list_orders failed."}</p>;
  if (orders.length === 0) return <p className="widget muted">{result.text || "No orders."}</p>;

  return (
    <div className="widget">
      <table>
        <caption>
          {orders.length} order{orders.length === 1 ? "" : "s"}, totalling {money.format(total)}
          {sort ? "" : ", newest first"}
        </caption>
        <thead>
          <tr>
            {COLUMNS.map((column) => (
              <th
                key={column.key}
                scope="col"
                className={column.numeric ? "numeric" : undefined}
                aria-sort={sort?.key === column.key ? (sort.ascending ? "ascending" : "descending") : "none"}
              >
                <button type="button" className="sort" onClick={() => sortBy(column.key)}>
                  {column.label}
                  <span aria-hidden="true">{sort?.key === column.key ? (sort.ascending ? " ▲" : " ▼") : ""}</span>
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shown.map((order) => (
            <tr key={order.order_id}>
              <th scope="row">{order.order_id}</th>
              <td>{order.order_date}</td>
              <td>{order.customer}</td>
              <td>{order.products}</td>
              <td className="numeric">{order.lines}</td>
              <td className="numeric">{money.format(order.total)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="footer">
        {cursor ? (
          <button type="button" onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        ) : (
          <span className="muted">That's every order for this request.</span>
        )}
        {loadError ? (
          <span className="error" role="alert">
            {loadError}
          </span>
        ) : null}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
