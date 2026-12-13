// OrdersTable: the screen for list_orders (MCP Apps), built from the widget
// library's DataTable (step 19).
//
// Shows the page of orders the tool returned as a table the user can sort,
// and a "Load more" button that asks for the next page by calling list_orders
// again THROUGH THE HOST (app.callServerTool), with the same filters the model
// used and the page's nextCursor. That call reaches /mcp with the signed-in
// user's own token, so the server checks the company again, and the cursor
// (sealed to this user and company) still fits.
//
// It only displays: it never holds a token or talks to the database.
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../_shared/theme.css";
import { callTool, useWidget } from "../_shared/useWidget";
import { DataTable, Empty, Failed, Loading, money, type Column } from "../_lib";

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

const COLUMNS: Column<Order>[] = [
  { key: "order_id", label: "Order" },
  { key: "order_date", label: "Date" },
  { key: "customer", label: "Customer" },
  { key: "products", label: "Products" },
  { key: "lines", label: "Lines", numeric: true },
  { key: "total", label: "Total", numeric: true, format: (order) => money.format(order.total) },
];

function OrdersTable() {
  const { app, connected, error, result, input } = useWidget<OrdersPage>("OrdersTable");
  const [orders, setOrders] = useState<Order[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // A new tool result (the model called list_orders again) starts over.
  useEffect(() => {
    if (result?.data) {
      setOrders(result.data.orders);
      setCursor(result.data.nextCursor);
      setLoadError(null);
    }
  }, [result]);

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

  if (error) return <Failed message={`Couldn't connect to the chat: ${error.message}`} />;
  if (!connected || !result) return <Loading what="orders" />;
  if (result.isError || !result.data) return <Failed message={result.text || "list_orders failed."} />;
  if (orders.length === 0) return <Empty message={result.text || "No orders."} />;

  const total = orders.reduce((sum, order) => sum + order.total, 0);
  return (
    <div className="widget">
      <DataTable
        caption={`${orders.length} order${orders.length === 1 ? "" : "s"}, totalling ${money.format(total)}. Newest first; click a heading to sort.`}
        columns={COLUMNS}
        rows={orders}
        rowKey={(order) => order.order_id}
        sortable
        footer={
          <>
            {cursor ? (
              <button type="button" onClick={() => void loadMore()} disabled={loading}>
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
          </>
        }
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
