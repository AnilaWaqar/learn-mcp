// The step 19 evaluation: 20 prompts, run by hand in Claude and ChatGPT.
//
//   npm run evals:dashboard            rebuild evals/dashboard-results.md
//   npm run evals:dashboard -- --todo  also list the prompts not yet run
//
// evals/dashboard.json holds the prompts: what the user says, the tool the
// model should call, the screen it shows and (for show_dashboard) the panel
// kinds it must include. While testing, record only what you SAW for each
// prompt in evals/dashboard-results.json:
//
//   "claude": {
//     "dash-quarter": { "tool": "show_dashboard", "panels": ["kpis", "trend", "ranking"], "screen": true, "note": "" }
//   }
//
// - tool: the first of this server's tools the model called (null: none).
// - panels: for show_dashboard, the kinds it asked for (from the tool call).
// - screen: did the widget appear? (false if the client showed text only.)
//
// This script decides each outcome from those observations, so every client
// is scored by the same rule, and writes the tables. It calls no model and
// no server: the hosts' widgets can only be seen in the hosts themselves.
//
// This file runs in Node, never in the Worker.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CLIENTS, PASSING, outcomeOf, renderResults, type EvalPrompt, type Results } from "./dashboard-score.ts";

async function main(): Promise<void> {
  const root = new URL("../", import.meta.url);
  const { prompts } = JSON.parse(await readFile(new URL("evals/dashboard.json", root), "utf8")) as { prompts: EvalPrompt[] };
  const results = JSON.parse(await readFile(new URL("evals/dashboard-results.json", root), "utf8")) as Results;
  const known = new Set(prompts.map((p) => p.id));
  for (const client of CLIENTS) {
    for (const id of Object.keys(results.observations[client] ?? {})) {
      if (!known.has(id)) throw new Error(`evals/dashboard-results.json: ${client} has a result for "${id}", which isn't a prompt in evals/dashboard.json.`);
    }
  }
  await writeFile(new URL("evals/dashboard-results.md", root), renderResults(prompts, results));
  for (const client of CLIENTS) {
    const passed = prompts.filter((p) => PASSING.includes(outcomeOf(p, results.observations[client]?.[p.id]))).length;
    const ran = prompts.filter((p) => outcomeOf(p, results.observations[client]?.[p.id]) !== "not run").length;
    console.log(`${client}: ${passed} of ${ran} run passed (${prompts.length - ran} not run)`);
    if (process.argv.includes("--todo")) {
      for (const p of prompts) if (outcomeOf(p, results.observations[client]?.[p.id]) === "not run") console.log(`  ${p.id}: ${p.prompt}`);
    }
  }
  console.log("Wrote evals/dashboard-results.md.");
}

// Run only when started as a script; the tests import the scoring rule.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
