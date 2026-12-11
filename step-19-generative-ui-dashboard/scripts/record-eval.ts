// Records one observation from the manual evaluation (step 19) in
// evals/dashboard-results.json, then rebuilds the results table:
//
//   node scripts/record-eval.ts <client> <prompt id> <tool|none> [panels,comma,separated|-] [screen yes|no] [note...]
//   node scripts/record-eval.ts claude dash-quarter show_dashboard kpis,trend,ranking yes
//
// It only writes what you saw; scripts/dashboard-score.ts decides the outcome.
// This file runs in Node, never in the Worker.
import { readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { CLIENTS, type Client, type Results } from "./dashboard-score.ts";

const [client, id, tool, panels, screen, ...note] = process.argv.slice(2);
if (!CLIENTS.includes(client as Client) || !id || !tool) {
  throw new Error("Usage: node scripts/record-eval.ts <claude|chatgpt> <prompt id> <tool|none> [panels|-] [yes|no] [note]");
}
const file = new URL("../evals/dashboard-results.json", import.meta.url);
const results = JSON.parse(await readFile(file, "utf8")) as Results;
const byClient = (results.observations[client as Client] ??= {});
byClient[id] = {
  tool: tool === "none" ? null : tool,
  ...(panels && panels !== "-" ? { panels: panels.split(",") } : {}),
  ...(screen ? { screen: screen === "yes" } : {}),
  ...(note.length ? { note: note.join(" ") } : {}),
};
await writeFile(file, JSON.stringify(results, null, 2) + "\n");
execFileSync(process.execPath, [new URL("./dashboard-evals.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")], { stdio: "inherit" });
