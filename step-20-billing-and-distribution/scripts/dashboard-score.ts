// The scoring rule of the step 19 evaluation, and the results table. Plain
// TypeScript with no Node imports, so scripts/dashboard-evals.ts (in Node)
// and test/dashboard-evals.test.ts (in the Workers runtime) share it.

export interface EvalPrompt {
  id: string;
  prompt: string;
  tool: string;
  widget: string | null;
  arguments: Record<string, unknown>;
  panels?: string[];
  also?: string[];
  why: string;
}

export interface Observation {
  tool: string | null;
  panels?: string[];
  screen?: boolean;
  note?: string;
}

export const CLIENTS = ["claude", "chatgpt"] as const;
export type Client = (typeof CLIENTS)[number];

export interface Results {
  about?: string;
  runs: Partial<Record<Client, { date: string; app: string; model?: string }>>;
  observations: Partial<Record<Client, Record<string, Observation>>>;
}

export type Outcome = "pass" | "pass (also)" | "wrong panels" | "no screen" | "wrong tool" | "no tool" | "not run";

// The one rule every client is scored by.
export function outcomeOf(p: EvalPrompt, seen: Observation | undefined): Outcome {
  if (!seen) return "not run";
  if (seen.tool === null) return "no tool";
  if (seen.tool !== p.tool) return p.also?.includes(seen.tool) ? "pass (also)" : "wrong tool";
  const missing = (p.panels ?? []).filter((kind) => !(seen.panels ?? []).includes(kind));
  if (missing.length > 0) return "wrong panels";
  // A prompt with a screen passes only if the screen appeared.
  if (p.widget && seen.screen === false) return "no screen";
  return "pass";
}

export const PASSING: Outcome[] = ["pass", "pass (also)"];

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function renderResults(prompts: EvalPrompt[], results: Results): string {
  const lines: string[] = [
    "# Step 19 evaluation results",
    "",
    "Built by `npm run evals:dashboard` from `evals/dashboard.json` (the 20 prompts) and `evals/dashboard-results.json` (what was seen in each client). Don't edit this file by hand.",
    "",
    "A prompt passes when the model calls the expected tool (or one listed as also acceptable), a `show_dashboard` call includes every expected panel kind, and the screen appears.",
    "",
    "## Summary",
    "",
    "| Client | App and date | Pass | Pass (also) | Fail | Not run |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const client of CLIENTS) {
    const outcomes = prompts.map((p) => outcomeOf(p, results.observations[client]?.[p.id]));
    const run = results.runs[client];
    const count = (match: (o: Outcome) => boolean) => outcomes.filter(match).length;
    lines.push(
      `| ${client === "claude" ? "Claude" : "ChatGPT"} | ${run ? cell(`${run.app}, ${run.date}${run.model ? `, ${run.model}` : ""}`) : "not run"} | ` +
        `${count((o) => o === "pass")} | ${count((o) => o === "pass (also)")} | ` +
        `${count((o) => !PASSING.includes(o) && o !== "not run")} | ${count((o) => o === "not run")} |`,
    );
  }
  lines.push("", "## Every prompt", "", "| # | Prompt | Expected tool | Screen | Claude | ChatGPT |", "| --- | --- | --- | --- | --- | --- |");
  prompts.forEach((p, index) => {
    const expected = p.panels ? `${p.tool} (${p.panels.join(", ")})` : p.tool;
    const column = (client: Client) => {
      const seen = results.observations[client]?.[p.id];
      const outcome = outcomeOf(p, seen);
      if (outcome === "not run") return "not run";
      const detail = outcome === "pass" ? "" : ` (${seen?.tool ?? "none"}${seen?.panels ? `: ${seen.panels.join(", ")}` : ""})`;
      return cell(`${outcome}${detail}${seen?.note ? `. ${seen.note}` : ""}`);
    };
    lines.push(`| ${index + 1} | ${cell(p.prompt)} | ${cell(expected)} | ${p.widget ?? "none"} | ${column("claude")} | ${column("chatgpt")} |`);
  });
  lines.push("", "## Why each prompt expects what it does", "");
  prompts.forEach((p, index) => lines.push(`${index + 1}. **${p.id}:** ${p.why}`));
  return lines.join("\n") + "\n";
}

