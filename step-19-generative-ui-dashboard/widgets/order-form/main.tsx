// OrderForm: the screen for open_order_form (MCP Apps), built from the widget
// library's Form, Field and PrimaryButton (step 19).
//
// open_order_form returns the company's customers and products. Here the user
// picks a customer, adds product lines with quantities, sees the total, and
// presses "Create order". Then the widget does two things through the HOST:
//
// 1. app.callServerTool → create_order. The host sends a tools/call to /mcp
//    with the signed-in user's own token, exactly like a call the model makes,
//    so the server verifies the token, re-reads the company and role, and
//    writes the order under row-level security in that company only. The
//    widget sends just an email and product names, never a company or user.
// 2. app.sendMessage → a short message in the chat ("I created order SO-…"),
//    so the conversation (and the model) knows the order exists.
//
// create_order is not idempotent (twice means two orders), so the button is
// disabled while the call runs and the form locks after a success.
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../_shared/theme.css";
import { callTool, useWidget } from "../_shared/useWidget";
import { Failed, Field, Form, Empty, Loading, PrimaryButton, money } from "../_lib";

interface FormOptions {
  customers: { name: string; email: string }[];
  products: { name: string; price: number }[];
  moreCustomers: boolean;
  moreProducts: boolean;
}

interface CreatedOrder {
  order_id: string;
  order_date: string;
  customer: string;
  total: number;
  lines: { product: string; quantity: number; unit_price: number; line_total: number }[];
}

interface Line {
  key: number;
  product: string; // a product name from the list, or "" before one is picked
  quantity: number;
}

// The same limits create_order checks, so the form can say so before sending.
const MAX_LINES = 20;
const MAX_QUANTITY = 1000;

let nextKey = 1;
const emptyLine = (): Line => ({ key: nextKey++, product: "", quantity: 1 });

type Status =
  { kind: "editing" } | { kind: "sending" } | { kind: "created"; order: CreatedOrder; told: boolean } | { kind: "failed"; message: string };

function OrderForm() {
  const { app, connected, error, result } = useWidget<FormOptions>("OrderForm");
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([emptyLine()]);
  const [status, setStatus] = useState<Status>({ kind: "editing" });

  // A new result (the model opened the form again) starts a fresh order.
  useEffect(() => {
    setCustomer("");
    setLines([emptyLine()]);
    setStatus({ kind: "editing" });
  }, [result]);

  const prices = useMemo(() => new Map((result?.data?.products ?? []).map((product) => [product.name, product.price])), [result]);
  const picked = lines.filter((line) => line.product !== "");
  const total = picked.reduce((sum, line) => sum + (prices.get(line.product) ?? 0) * line.quantity, 0);

  // What's still missing, in words; the button stays off until it's empty.
  const problems: string[] = [];
  if (!customer) problems.push("Pick a customer.");
  if (picked.length === 0) problems.push("Add at least one product.");
  if (picked.some((line) => !Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > MAX_QUANTITY)) {
    problems.push(`Each quantity must be a whole number from 1 to ${MAX_QUANTITY}.`);
  }
  const locked = status.kind === "sending" || status.kind === "created";

  function updateLine(key: number, change: Partial<Line>) {
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...change } : line)));
    if (status.kind === "failed") setStatus({ kind: "editing" });
  }

  async function createOrder() {
    if (!app || problems.length > 0 || locked) return;
    setStatus({ kind: "sending" });
    const args = {
      customer_email: customer,
      lines: picked.map((line) => ({ product: line.product, quantity: line.quantity })),
    };
    try {
      // (1) The tool call, through the host, with the user's own token.
      const reply = await callTool<CreatedOrder>(app, "create_order", args);
      if (reply.isError || !reply.data) {
        // create_order's own message: what to fix. Nothing was saved.
        setStatus({ kind: "failed", message: reply.text || "create_order failed, and nothing was saved." });
        return;
      }
      const order = reply.data;
      setStatus({ kind: "created", order, told: false });
      // (2) Tell the conversation, if the host accepts messages from apps.
      if (app.getHostCapabilities()?.message) {
        // This message goes into the chat AS THE USER, so it carries only
        // what the server made (the order number, counts, the total) and no
        // stored text: a customer or product name is data someone typed, and
        // in a user message an instruction hidden in it would read as the
        // user's own request (step 16). The names are in the form above.
        const units = order.lines.reduce((sum, line) => sum + line.quantity, 0);
        const text =
          `I created order ${order.order_id} in the order form: ${order.lines.length} line(s), ${units} unit(s), ` +
          `total ${money.format(order.total)}.`;
        const sent = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
        setStatus({ kind: "created", order, told: !sent.isError });
      }
    } catch (failure) {
      // The call itself failed (connection lost, timeout): it may or may not
      // have gone through, so don't invite a blind retry.
      setStatus({
        kind: "failed",
        message:
          `Couldn't reach the server (${failure instanceof Error ? failure.message : "unknown error"}). ` +
          "Ask in the chat to list this customer's orders before trying again, so it isn't created twice.",
      });
    }
  }

  function startOver() {
    setCustomer("");
    setLines([emptyLine()]);
    setStatus({ kind: "editing" });
  }

  if (error) return <Failed message={`Couldn't connect to the chat: ${error.message}`} />;
  if (!connected || !result) return <Loading what="the order form" />;
  if (result.isError || !result.data) return <Failed message={result.text || "open_order_form failed."} />;
  const { customers, products, moreCustomers, moreProducts } = result.data;
  if (customers.length === 0 || products.length === 0) return <Empty message={result.text} />;

  const usedProducts = new Set(picked.map((line) => line.product));

  return (
    <div className="widget">
      <Form
        title="New order"
        caption="Prices are today's list prices; the order is charged the price at the moment it's created."
        actions={
          status.kind === "created" ? (
            <button type="button" onClick={startOver}>
              Start another order
            </button>
          ) : (
            <PrimaryButton
              label="Create order"
              busyLabel="Creating…"
              busy={status.kind === "sending"}
              disabled={!app || problems.length > 0 || locked}
              onClick={() => void createOrder()}
            />
          )
        }
        status={
          status.kind === "created" ? (
            <span className="success">
              Created order <strong>{status.order.order_id}</strong> for {status.order.customer}, total {money.format(status.order.total)}.
              {status.told ? " Added to the chat." : ""}
            </span>
          ) : status.kind === "failed" ? (
            <span className="error">{status.message}</span>
          ) : problems.length > 0 ? (
            <span className="muted">{problems[0]}</span>
          ) : null
        }
      >
        <Field id="customer" label="Customer" hint={moreCustomers ? `Only the first ${customers.length} customers are listed.` : null}>
          <select id="customer" value={customer} disabled={locked} onChange={(event) => setCustomer(event.target.value)}>
            <option value="">Choose a customer…</option>
            {customers.map((option) => (
              <option key={option.email} value={option.email}>
                {option.name} ({option.email})
              </option>
            ))}
          </select>
        </Field>

        <div className="w-scroll">
          <table>
            <caption className="sr-only">Order lines</caption>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className="numeric">
                  Quantity
                </th>
                <th scope="col" className="numeric">
                  Price
                </th>
                <th scope="col" className="numeric">
                  Line total
                </th>
                <th scope="col">
                  <span className="sr-only">Remove</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line, index) => {
                const price = prices.get(line.product);
                return (
                  <tr key={line.key}>
                    <td>
                      <select
                        aria-label={`Product, line ${index + 1}`}
                        value={line.product}
                        disabled={locked}
                        onChange={(event) => updateLine(line.key, { product: event.target.value })}
                      >
                        <option value="">Choose a product…</option>
                        {products.map((option) => (
                          // A product already on another line can't be picked twice:
                          // create_order wants each product once.
                          <option
                            key={option.name}
                            value={option.name}
                            disabled={usedProducts.has(option.name) && option.name !== line.product}
                          >
                            {option.name}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="numeric">
                      <input
                        type="number"
                        aria-label={`Quantity, line ${index + 1}`}
                        min={1}
                        max={MAX_QUANTITY}
                        step={1}
                        value={line.quantity}
                        disabled={locked}
                        onChange={(event) => updateLine(line.key, { quantity: event.target.valueAsNumber })}
                      />
                    </td>
                    <td className="numeric">{price === undefined ? "—" : money.format(price)}</td>
                    <td className="numeric">
                      {price === undefined || !Number.isFinite(line.quantity) ? "—" : money.format(price * line.quantity)}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="w-remove"
                        aria-label={`Remove line ${index + 1}`}
                        disabled={locked || lines.length === 1}
                        onClick={() => setLines((current) => current.filter((other) => other.key !== line.key))}
                      >
                        ×
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <td>
                  <button
                    type="button"
                    disabled={locked || lines.length >= MAX_LINES || lines.length >= products.length}
                    onClick={() => setLines((current) => [...current, emptyLine()])}
                  >
                    + Add a product
                  </button>
                </td>
                <th scope="row" colSpan={2} className="numeric">
                  Total
                </th>
                <td className="numeric w-total">{money.format(total)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
        {moreProducts ? <p className="w-hint muted">Only the first {products.length} products are listed.</p> : null}
      </Form>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
