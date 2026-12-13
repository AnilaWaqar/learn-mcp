// The public pages a directory listing needs (step 20, DISTRIBUTION.md):
//   /privacy  the privacy policy (Claude and OpenAI both require one)
//   /terms    the terms of service (OpenAI requires them)
//   /plans    an information-only page about the plans, with no checkout and
//             no upgrade link: what a ChatGPT listing may point to (OpenAI's
//             plugin guidelines, 5.1).
// They're DRAFTS written for this bootcamp's fictional client, Stockroom. A
// real client's lawyer must review them before any real listing.
import { PAID_PLANS, PLANS, PLAN_IDS } from "./plans";

export const LEGAL_PATHS = ["/privacy", "/terms", "/plans"] as const;
const UPDATED = "11 December 2026";

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, sections: [string, string[]][]): Response {
  const body = sections
    .map(([heading, paras]) => `<h2>${escape(heading)}</h2>${paras.map((p) => `<p>${escape(p)}</p>`).join("")}`)
    .join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title><style>body{font-family:system-ui,sans-serif;max-width:44rem;margin:3rem auto;padding:0 1rem;line-height:1.55;color:#1f2328}h1{font-size:1.6rem}h2{font-size:1.1rem;margin-top:1.6rem}</style></head>
<body><h1>${escape(title)}</h1><p><em>Draft. Last updated ${UPDATED}.</em></p>${body}</body></html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=3600", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" },
  });
}

const fmt = (n: number) => n.toLocaleString("en-US");

export function serveLegalPage(pathname: string, method: string): Response | null {
  if (!(LEGAL_PATHS as readonly string[]).includes(pathname)) return null;
  if (method !== "GET" && method !== "HEAD") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });

  if (pathname === "/privacy") {
    return page("Stockroom sales assistant: privacy policy", [
      ["Who we are", ["Stockroom provides the Stockroom sales assistant, an MCP server that AI apps such as Claude and ChatGPT connect to on behalf of a company's staff. Contact: privacy@stockroom.example."]],
      ["What we collect", [
        "Account data: your name, email address, a password hash (or your company's single sign-on identity), the companies you belong to and your role in each.",
        "Business data your company puts in: customers (names and email addresses), products, orders, imports, sales reports, settings, playbooks and policy documents.",
        "Usage data: for each tool call, the time, the tool's name, the company, the user, the AI app used, how long it took and whether it succeeded. Never the call's arguments or results.",
        "Billing data: your company's plan, its usage counts and the Stripe customer and subscription IDs. Card details go only to Stripe, on Stripe's own page; we never see or store them.",
      ]],
      ["How we use it", ["Only to run the service for your company: answer your tool calls, enforce your plan's limits, keep the audit log your company's security team can ask for, and fix problems. We don't sell data, use it for advertising, or train AI models on it."]],
      ["Who we share it with", [
        "Our processors, only as needed to run the service: Cloudflare (hosting, the sign-in database, caches, queues), Neon (the business database), Cloudflare Workers AI (search by meaning, on text your company added) and Stripe (payments).",
        "The AI app you connect receives the results of the tools you call through it, under that app's own privacy policy.",
        "Each company's data is kept apart from every other company's: one company can never read another's.",
      ]],
      ["How long we keep it", ["Business data: while your company's account is open, and deleted within 30 days after it closes. Audit records: 12 months. Server logs and traces: up to 30 days. Billing records: as long as tax law requires."]],
      ["Your choices", ["Your company's admin can remove members, and you can disconnect the AI app at any time. To see, correct, export or delete your data, email privacy@stockroom.example; we answer within 30 days."]],
      ["Security", ["Sign-in uses OAuth with short-lived tokens; every request is checked against your company and role; data is encrypted in transit; destructive actions ask you to confirm first."]],
    ]);
  }

  if (pathname === "/terms") {
    return page("Stockroom sales assistant: terms of service", [
      ["The service", ["Stockroom gives your company's staff a sales assistant inside AI apps. These terms are between Stockroom and the company that signs up."]],
      ["Accounts", ["Your company's admins decide who joins and what role they have. You're responsible for keeping your sign-in safe and for what is done with your account."]],
      ["Plans and payment", [`Every company starts on the Free plan. Paid plans are monthly subscriptions paid through Stripe, and can be cancelled at any time; a cancelled plan returns to Free at the end of the paid period. Each plan has monthly usage limits; when a limit is reached, further use waits until the next month or an upgrade.`]],
      ["Acceptable use", ["Don't use the service to break the law, to get at another company's data, to overload it on purpose, or to store payment card or other sensitive personal data in it."]],
      ["Your data", ["Your company owns its data. We use it only to provide the service, as our privacy policy says."]],
      ["AI answers", ["Answers come from AI apps working with your data. Check important numbers before you rely on them; forecasts are estimates."]],
      ["Liability and changes", ["The service is provided as is, to the extent the law allows. We'll tell admins by email at least 30 days before a change to these terms that affects them. Contact: support@stockroom.example."]],
    ]);
  }

  // /plans: information only. No prices to click, no link to checkout.
  return page("Stockroom plans", [
    ["What each plan includes", PLAN_IDS.map((id) => {
      const plan = PLANS[id];
      return `${plan.name}: ${fmt(plan.limits.calls)} tool calls and ${fmt(plan.limits.report_months)} report-months a month (a one-year sales report uses 12).`;
    })],
    ["Changing plans", [`Paid plans (${PAID_PLANS.map((p) => PLANS[p].name).join(" and ")}) are managed by an owner or admin of your company in Stockroom's own app, outside any AI chat. Usage counts reset on the 1st of each month (UTC).`]],
  ]);
}
