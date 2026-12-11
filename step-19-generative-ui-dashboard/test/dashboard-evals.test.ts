import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import evalSet from "../evals/dashboard.json";
import results from "../evals/dashboard-results.json";
import { CLIENTS, outcomeOf, renderResults, type EvalPrompt, type Results } from "../scripts/dashboard-score";
import { PANEL_KINDS, dashboardInput } from "../src/dashboard";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql";
import { connectUser, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply, toolCall } from "./mcp";
import { hasDatabase, owner } from "./owner";

// The step 19 evaluation (prompt 5): 20 prompts run by hand in Claude and
// ChatGPT. Here: the set itself is sound (every entry is a call the server
// accepts and shows the screen it says), and the scoring rule in
// scripts/dashboard-evals.ts is the one we mean. Whether a model picks these
// tools is what the manual run records.

const PROMPTS = evalSet.prompts as EvalPrompt[];

describe("the evaluation set (evals/dashboard.json)", () => {
  it("has 20 prompts with unique ids, most of them showing a screen and some deliberately none", () => {
    expect(PROMPTS).toHaveLength(20);
    expect(new Set(PROMPTS.map((p) => p.id)).size).toBe(20);
    expect(PROMPTS.filter((p) => p.tool === "show_dashboard").length).toBeGreaterThanOrEqual(6);
    expect(new Set(PROMPTS.map((p) => p.widget).filter(Boolean)).size).toBeGreaterThanOrEqual(4);
    expect(PROMPTS.filter((p) => p.widget === null).length).toBeGreaterThanOrEqual(3);
  });

  it.each(PROMPTS.filter((p) => p.tool === "show_dashboard"))("$id: a dashboard the schema accepts, with the panels it expects", (p) => {
    const parsed = dashboardInput.parse(p.arguments);
    const kinds = parsed.panels.map((panel) => panel.kind);
    for (const kind of p.panels ?? []) {
      expect(PANEL_KINDS).toContain(kind);
      expect(kinds).toContain(kind);
    }
  });

  it("has results only for prompts in the set", () => {
    const ids = new Set(PROMPTS.map((p) => p.id));
    for (const client of CLIENTS) {
      for (const id of Object.keys((results as Results).observations[client] ?? {})) expect(ids.has(id), `${client}: ${id}`).toBe(true);
    }
  });
});

describe("the scoring rule", () => {
  const dashboard = PROMPTS.find((p) => p.id === "dash-quarter")!;
  const noScreen = PROMPTS.find((p) => p.widget === null)!;

  it("passes the expected tool with every expected panel and the screen shown", () => {
    expect(outcomeOf(dashboard, { tool: "show_dashboard", panels: ["trend", "kpis", "ranking", "orders"], screen: true })).toBe("pass");
  });

  it("fails a missing panel, a missing screen or another tool, and counts an acceptable one separately", () => {
    expect(outcomeOf(dashboard, { tool: "show_dashboard", panels: ["kpis"], screen: true })).toBe("wrong panels");
    expect(outcomeOf(dashboard, { tool: "show_dashboard", panels: ["kpis", "trend", "ranking"], screen: false })).toBe("no screen");
    expect(outcomeOf(dashboard, { tool: "get_sales_summary", screen: true })).toBe("wrong tool");
    expect(outcomeOf(dashboard, { tool: null })).toBe("no tool");
    expect(outcomeOf(dashboard, undefined)).toBe("not run");
    const withAlso = PROMPTS.find((p) => p.also?.length)!;
    expect(outcomeOf(withAlso, { tool: withAlso.also![0]!, screen: true })).toBe("pass (also)");
  });

  it("doesn't need a screen for a prompt that expects none", () => {
    expect(outcomeOf(noScreen, { tool: noScreen.tool, screen: false })).toBe("pass");
  });

  it("writes one row per prompt and a summary per client", () => {
    const text = renderResults(PROMPTS, { runs: {}, observations: { claude: { [dashboard.id]: { tool: "show_dashboard", panels: ["kpis"], screen: true } } } });
    expect(text).toContain("| Claude | not run | 0 | 0 | 1 | 19 |");
    expect(text).toContain("wrong panels (show_dashboard: kpis)");
    expect(text.match(/^\| \d+ \|/gm)).toHaveLength(20);
  });
});

// Against the running server: every tool exists, shows the screen the set
// says, is read-only (so the manual run can't change data except where noted),
// and answers each prompt's arguments without an error for a company with the
// demo data.
let alice: ConnectedUser;
let nextId = 19_500_000;

beforeAll(async () => {
  if (!hasDatabase) return;
  alice = await connectUser("Eval Alice");
  await owner().begin(async (tx) => {
    for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [alice.orgId, DEMO_ORG]);
  });
}, 120_000);

afterAll(async () => {
  if (!hasDatabase) return;
  await owner().begin(async (tx) => {
    for (const table of ["order_items", "orders", "customers", "products", "categories", "company_settings"]) {
      await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [alice.orgId]);
    }
  });
});

describe.skipIf(!hasDatabase)("the evaluation set, against the server", { timeout: 120_000 }, () => {
  it("names real tools, with the screens the set expects", async () => {
    const reply = await readReply(await exports.default.fetch(mcpRequest(nextId++, "tools/list", {}, bearer(alice.token))));
    const tools = new Map(
      (reply.result?.tools as { name: string; annotations?: { readOnlyHint?: boolean }; _meta?: { ui?: { resourceUri?: string } } }[]).map((t) => [t.name, t]),
    );
    for (const p of PROMPTS) {
      const tool = tools.get(p.tool);
      expect(tool, p.tool).toBeDefined();
      const widget = tool?._meta?.ui?.resourceUri?.replace(/^ui:\/\/stockroom\//, "").replace(/\.html$/, "") ?? null;
      expect(widget, p.id).toBe(p.widget);
      expect(tool?.annotations?.readOnlyHint, `${p.id}: ${p.tool} is read-only`).toBe(true);
      for (const other of p.also ?? []) expect(tools.has(other), other).toBe(true);
    }
  });

  it.each(PROMPTS)("$id: $tool answers its arguments without an error", async (p) => {
    const reply = await readReply(await exports.default.fetch(toolCall(nextId++, p.tool, p.arguments, alice.token)));
    const text = (reply.result?.content as { text: string }[] | undefined)?.[0]?.text;
    expect(reply.result?.isError ?? false, text).toBe(false);
  });
});
