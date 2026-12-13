import { describe, expect, it } from "vitest";
import { WIDGETS } from "../src/widgets";
import barChart from "../widgets/_lib/BarChart.tsx?raw";
import dataTable from "../widgets/_lib/DataTable.tsx?raw";
import form from "../widgets/_lib/Form.tsx?raw";
import kpiCard from "../widgets/_lib/KpiCard.tsx?raw";
import panel from "../widgets/_lib/Panel.tsx?raw";
import reportView from "../widgets/_lib/ReportView.tsx?raw";
import dashboard from "../widgets/dashboard/main.tsx?raw";
import myPlan from "../widgets/my-plan/main.tsx?raw";
import orderForm from "../widgets/order-form/main.tsx?raw";
import ordersTable from "../widgets/orders-table/main.tsx?raw";
import salesChart from "../widgets/sales-chart/main.tsx?raw";
import taskStatus from "../widgets/task-status/main.tsx?raw";

// The widget library (step 19, prompt 3): the screens are built from five
// shared parts, and each screen's description tells the model when to pick it
// and what to pick instead. Offline: it reads source text, not a database.

const LIBRARY = { BarChart: barChart, DataTable: dataTable, Form: form, KpiCard: kpiCard, Panel: panel, ReportView: reportView };
const SCREENS = { dashboard, "my-plan": myPlan, "order-form": orderForm, "orders-table": ordersTable, "sales-chart": salesChart, "task-status": taskStatus };

describe("the widget library", () => {
  it.each(Object.entries(LIBRARY))("%s never puts text from a tool result into the page as HTML", (_, source) => {
    // Lesson 20.7: names and notes are data someone typed, so they're React text.
    expect(source).not.toMatch(/dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML/);
  });

  it.each(Object.entries(LIBRARY).filter(([name]) => name !== "Panel"))("%s takes the shared title and caption props", (_, source) => {
    expect(source).toMatch(/PanelProps/);
  });

  it.each(Object.entries(SCREENS))("the %s screen is built from the library, with no styles of its own", (_, source) => {
    expect(source).toContain('from "../_lib"');
    expect(source).not.toMatch(/import "\.\/[a-z-]+\.css"/);
    expect(source).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
  });
});

// Step 20 (lesson 20.15): no screen holds a checkout.
describe("the plan screen", () => {
  it("has no card field, payment form or Stripe script, and opens links through the host", () => {
    expect(myPlan).not.toMatch(/card ?number|cvc|stripe\.js|js\.stripe\.com|<form|<iframe/i);
    expect(myPlan).toContain("app.openLink");
  });
});

describe("the screens' descriptions, for the model", () => {
  const KINDS: Record<keyof typeof WIDGETS, string> = {
    ordersTable: "TABLE",
    salesChart: "CHART",
    orderForm: "FORM",
    taskStatus: "REPORT",
    dashboard: "DASHBOARD",
    myPlan: "PLAN",
  };

  it.each(Object.entries(WIDGETS))("%s says which part it is, when to pick it and what to pick instead", (key, widget) => {
    expect(widget.description).toContain(KINDS[key as keyof typeof WIDGETS]);
    expect(widget.description).toMatch(/Pick it /);
    expect(widget.description).toMatch(/\bNot /);
    expect(widget.description.length).toBeLessThan(500);
  });
});
