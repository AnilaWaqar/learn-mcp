// What the model can do when an event arrives (step 15, prompt 5).
//
// An event only says what happened. To make it useful, every occurrence comes
// with suggested next steps: real tool calls on this server, with their
// arguments filled in from the event. Two kinds:
//   - "show": read-only, and shows a widget (the orders table or the sales
//     chart). The model may call it straight away to show the user what
//     happened.
//   - "offer": starts work (a report task). The model offers it and calls it
//     only after the user says yes. An event is outside input; it never
//     starts work by itself.
// The same steps are described in the responding-to-events skill, so a
// client that receives an event any way (a webhook, events/poll or
// list_recent_events) can follow them.
import { ORDER_CREATED, THRESHOLD_REACHED, type EventOccurrence } from "./events";

export interface NextStep {
  kind: "show" | "offer";
  tool: "list_orders" | "get_sales_summary" | "generate_sales_report";
  arguments: Record<string, string | number>;
  // One sentence for the model: why this step, and what it shows or starts.
  why: string;
}

// The last day of a YYYY-MM month, as YYYY-MM-DD.
function lastDayOf(month: string): string {
  const [year, mon] = month.split("-").map(Number) as [number, number];
  const day = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  return `${month}-${String(day).padStart(2, "0")}`;
}

// The next steps for one occurrence. `largeSale` is the company's
// sales_threshold setting (an order at or above it is a large sale), or null.
export function nextStepsFor(occurrence: Pick<EventOccurrence, "name" | "data">, largeSale: number | null = null): NextStep[] {
  if (occurrence.name === ORDER_CREATED) {
    const data = occurrence.data as { order_date: string; total: number };
    const steps: NextStep[] = [
      {
        kind: "show",
        tool: "list_orders",
        arguments: { from: data.order_date, to: data.order_date, limit: 10 },
        why: "Shows the day's orders as a table, with this new order at the top.",
      },
    ];
    if (largeSale !== null && data.total >= largeSale) {
      const month = data.order_date.slice(0, 7);
      steps.push({
        kind: "show",
        tool: "get_sales_summary",
        arguments: { group_by: "customer", from: `${month}-01`, to: lastDayOf(month), limit: 5 },
        why: "A large sale (at or above the company's sales threshold): shows the month's top customers as a chart.",
      });
    }
    return steps;
  }
  if (occurrence.name === THRESHOLD_REACHED) {
    const data = occurrence.data as { month: string };
    return [
      {
        kind: "show",
        tool: "get_sales_summary",
        arguments: { group_by: "month", from: `${data.month.slice(0, 4)}-01-01`, to: lastDayOf(data.month) },
        why: "Shows the year so far, month by month, as a chart, with the month that reached the target last.",
      },
      {
        kind: "offer",
        tool: "generate_sales_report",
        arguments: { year: Number(data.month.slice(0, 4)) },
        why: "Offer the year's sales report (a long-running task). Start it only if the user says yes.",
      },
    ];
  }
  return [];
}
