// MyPlan: the screen for get_my_plan (MCP Apps, step 20), built from the
// widget library's KpiRow and Panel.
//
// It shows the company's plan and this month's usage. It holds NO checkout:
// no card field, no Stripe script, no payment form (book lesson 20.15, "no
// screen holds a checkout"). For an owner or admin it shows the upgrade links
// the server made; pressing one asks the HOST to open the link in the browser
// (app.openLink), outside the chat, where Stripe's own page takes payment.
// The plan changes only when Stripe's webhook tells the server.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../_shared/theme.css";
import { useWidget } from "../_shared/useWidget";
import { Failed, KpiRow, Loading, Panel, PrimaryButton } from "../_lib";

interface UsageRow {
  meter: string;
  label: string;
  used: number;
  limit: number;
  percent: number;
}

interface PlanView {
  plan: string;
  plan_name: string;
  status: string;
  period: string;
  resets_at: string;
  usage: UsageRow[];
  is_admin: boolean;
  upgrades: { plan: string; name: string; price_usd_per_month: number; link: string | null }[];
}

const count = new Intl.NumberFormat("en-US");
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

function MyPlan() {
  const { app, connected, error, result } = useWidget<PlanView>("MyPlan");
  const [note, setNote] = useState<string | null>(null);

  if (error) return <Failed message={`Couldn't connect to the chat: ${error.message}`} />;
  if (!connected || !result) return <Loading what="your plan" />;
  if (result.isError || !result.data) return <Failed message={result.text || "get_my_plan failed."} />;
  const view = result.data;

  async function open(link: string) {
    if (!app) return;
    setNote(null);
    // The host opens it in the browser (or asks the user first). If it can't,
    // say so: the same link is in the text answer.
    const opened = await app.openLink({ url: link }).catch(() => ({ isError: true }));
    setNote(opened.isError ? "This app couldn't open the link. The same link is in the chat's answer." : "Opened Stripe Checkout in your browser.");
  }

  return (
    <main className="widget">
      <KpiRow
        title={`${view.plan_name} plan`}
        caption={`Usage for ${view.period}. The counts reset on ${day(view.resets_at)} (UTC).${view.status !== "none" ? ` Subscription: ${view.status}.` : ""}`}
        items={view.usage.map((row) => ({ label: row.label, value: `${count.format(row.used)} of ${count.format(row.limit)} (${row.percent}%)` }))}
      />
      {view.usage.map((row) => (
        <p key={row.meter} className="muted">
          <label>
            {row.label}{" "}
            <progress max={row.limit} value={Math.min(row.used, row.limit)} aria-valuetext={`${row.percent}% used`} />
          </label>
        </p>
      ))}
      {view.upgrades.length > 0 ? (
        <Panel
          title="Upgrade"
          caption={
            view.is_admin
              ? "Each button opens Stripe Checkout (test mode) in your browser. You pay there, not in the chat."
              : "Only an owner or admin of your company can upgrade."
          }
        >
          {view.upgrades.map((up) => (
            <p key={up.plan}>
              {up.name}: ${up.price_usd_per_month} a month{" "}
              {up.link ? <PrimaryButton label={`Upgrade to ${up.name}`} onClick={() => void open(up.link!)} /> : null}
            </p>
          ))}
          {note ? (
            <p className="muted" role="status">
              {note}
            </p>
          ) : null}
        </Panel>
      ) : null}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <MyPlan />
  </StrictMode>,
);
