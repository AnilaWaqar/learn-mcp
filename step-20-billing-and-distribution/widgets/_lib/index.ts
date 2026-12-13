// The widget library (step 19): five building blocks every screen is made
// from, so the screens look and behave alike and the dashboard can combine
// them. Each takes `title` and `caption` plus its own data; none calls a tool
// by itself.
//
//   KpiCard / KpiRow  headline numbers and their change
//   DataTable         rows, sortable, with an optional footer
//   BarChart          bars (actual or estimate) plus the same numbers as a table
//   Form, Field, PrimaryButton   input that ends in one action
//   ReportView        a job's progress, then its result
export { BarChart, type Bar, type BarChartProps } from "./BarChart";
export { DataTable, type Column, type DataTableProps } from "./DataTable";
export { Field, Form, PrimaryButton, type FormProps } from "./Form";
export { KpiCard, KpiRow, type Kpi } from "./KpiCard";
export { Empty, Failed, Loading, Panel, type PanelProps } from "./Panel";
export { ReportView, type Ranking, type ReportProgress, type ReportViewProps } from "./ReportView";
export * from "./format";
