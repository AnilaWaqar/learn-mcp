// The tool-choice evals (step 17): does Claude pick the right tool, with the
// right arguments, for what a Stockroom user says?
//
//   npm run evals                     both parts
//   npm run evals -- --part choice    only the choice-only part
//   npm run evals -- --part connector only the connector part
//   npm run evals -- --only id1,id2   only some prompts (ids from evals/tool-choice.json)
//
// Part 1, choice only: reads the tool definitions from the deployed server's
// tools/list, sends each prompt in evals/tool-choice.json to the Claude API
// with those definitions, and checks the FIRST tool call the model makes. It
// runs nothing: the tool call is only read, never sent to the server.
//
// Part 2, connector: the prompts marked `connector: true` (read-only ones),
// with the deployed server attached through the Claude API's MCP connector,
// which really runs the tools the model calls. Only read-only tools are
// enabled (readOnlyHint in tools/list), so this part can't change any data.
// The connector returns no widgets: those are checked in the manual pass.
//
// It writes evals/results.md (the tables) and evals/results.json (every
// answer). Needs ANTHROPIC_API_KEY and the eval user (npm run evals:setup) in
// .dev.vars. Each run costs a little: the cost is printed at the end.
//
// This file runs in Node, never in the Worker.
import Anthropic from "@anthropic-ai/sdk";
import { readFile, writeFile } from "node:fs/promises";
import { connectFromEnv, type EvalConnection } from "./eval-connect.ts";

const MODEL = "claude-opus-5-5";
// Claude Opus 5.5's rates, US$ per million tokens: input, output, cache write
// (5 minutes, 1.25 x input) and cache read.
const PRICE = { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 };
// Claude Opus 5.5 defaults to medium effort; set it so a change of default
// can't change the results unnoticed.
const EFFORT = "medium";
// Opus 5.5 may decline a request in a safety category; with this beta, the
// API answers from a fallback model instead. The results record which model
// answered.
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const MCP_BETA = "mcp-client-2025-11-20";
const PARALLEL = 4;
const PROTOCOL_VERSION = "2026-07-28";

// What a chat app tells the model about itself; kept the same on every
// request, so the tools and this prompt are served from the prompt cache.
const SYSTEM =
  "You are the assistant in a chat app. The user has connected their company's Stockroom server, " +
  "which sells AI-native back-office software to small distributors and retailers. Use its tools to do what the user asks. " +
  "Today's date is 2026-12-09.";

interface EvalPrompt {
  id: string;
  role: "manager" | "staff";
  prompt: string;
  tool: string;
  arguments: Record<string, unknown>;
  free_text?: string[];
  widget: string | null;
  also?: string[];
  may_ask_first?: boolean;
  connector?: boolean;
}

interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown> & { properties?: Record<string, unknown>; required?: string[] };
  annotations?: { readOnlyHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
}

type Outcome = "pass" | "pass (also)" | "pass (asked first)" | "pass (looked first)" | "wrong arguments" | "wrong tool" | "no tool" | "error";

interface ChoiceResult {
  id: string;
  role: string;
  prompt: string;
  expected: string;
  chose: string | null;
  arguments: unknown;
  argumentProblems: string[];
  extraArguments: string[];
  widget: string | null;
  outcome: Outcome;
  model: string;
  text: string;
}

interface ConnectorResult {
  id: string;
  prompt: string;
  expected: string;
  called: string[];
  toolErrors: number;
  answered: boolean;
  outcome: "pass" | "pass (also)" | "wrong tool" | "no tool" | "tool error" | "error";
  model: string;
  answer: string;
}

const usage = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };

function addUsage(u: Anthropic.Beta.BetaUsage): void {
  usage.input += u.input_tokens;
  usage.output += u.output_tokens;
  usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
  usage.cacheRead += u.cache_read_input_tokens ?? 0;
}

function cost(): number {
  return (
    (usage.input * PRICE.input + usage.output * PRICE.output + usage.cacheWrite * PRICE.cacheWrite + usage.cacheRead * PRICE.cacheRead) /
    1_000_000
  );
}

// ---------------------------------------------------------------------------
// The server's tools

async function listTools(connection: EvalConnection): Promise<McpTool[]> {
  const response = await fetch(`${connection.server}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${connection.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "1.0.0" },
        },
      },
    }),
  });
  let text = await response.text();
  if (!response.ok) throw new Error(`tools/list failed: HTTP ${response.status} ${text.slice(0, 200)}`);
  // A server may answer as an event stream: the JSON is on the data: line.
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    text = text.split("\n").find((line) => line.startsWith("data:"))?.slice(5) ?? "";
  }
  const reply = JSON.parse(text) as { result?: { tools: McpTool[] }; error?: { message: string } };
  if (!reply.result) throw new Error(`tools/list failed: ${reply.error?.message ?? "no result"}`);
  return reply.result.tools;
}

// The MCP definitions as Claude API tools. The last one marks the end of the
// cached prefix (tools come first in a request, then the system prompt).
function apiTools(tools: McpTool[]): Anthropic.Beta.BetaTool[] {
  return tools.map((tool, index) => {
    const { $schema: _dialect, ...schema } = tool.inputSchema;
    return {
      name: tool.name,
      description: tool.description ?? "",
      input_schema: schema as Anthropic.Beta.BetaTool.InputSchema,
      ...(index === tools.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}),
    };
  });
}

function widgetOf(tool: McpTool | undefined): string | null {
  const uri = tool?._meta?.ui?.resourceUri;
  return uri ? uri.replace(/^ui:\/\/stockroom\//, "").replace(/\.html$/, "") : null;
}

// Catches a mistake in evals/tool-choice.json before any money is spent.
function checkEvalSet(prompts: EvalPrompt[], tools: McpTool[]): void {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const problems: string[] = [];
  for (const p of prompts) {
    const tool = byName.get(p.tool);
    if (!tool) {
      problems.push(`${p.id}: no tool named ${p.tool}`);
      continue;
    }
    for (const key of Object.keys(p.arguments)) {
      if (!(key in (tool.inputSchema.properties ?? {}))) problems.push(`${p.id}: ${p.tool} has no argument ${key}`);
    }
    for (const key of tool.inputSchema.required ?? []) {
      if (!(key in p.arguments)) problems.push(`${p.id}: ${p.tool} needs ${key}`);
    }
    for (const other of p.also ?? []) if (!byName.has(other)) problems.push(`${p.id}: no tool named ${other}`);
    if (p.widget !== widgetOf(tool)) problems.push(`${p.id}: ${p.tool} shows ${widgetOf(tool) ?? "no widget"}, not ${p.widget ?? "none"}`);
    if (p.connector && tool.annotations?.readOnlyHint !== true) problems.push(`${p.id}: ${p.tool} isn't read-only, so it can't run through the connector`);
  }
  if (problems.length > 0) throw new Error(`evals/tool-choice.json doesn't match the server:\n  ${problems.join("\n  ")}`);
}

// ---------------------------------------------------------------------------
// Comparing arguments

function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") return a.trim().toLowerCase() === b.trim().toLowerCase();
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((key) => sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
  }
  return a === b;
}

function compareArguments(p: EvalPrompt, actual: Record<string, unknown>): { problems: string[]; extra: string[] } {
  const problems: string[] = [];
  for (const [key, want] of Object.entries(p.arguments)) {
    const got = actual[key];
    if (p.free_text?.includes(key)) {
      if (typeof got !== "string" || got.trim() === "") problems.push(`${key} missing`);
    } else if (!sameValue(got, want)) {
      problems.push(`${key}: ${JSON.stringify(got) ?? "missing"} (want ${JSON.stringify(want)})`);
    }
  }
  // Extra arguments (a limit, say) are allowed but shown in the table.
  const extra = Object.keys(actual).filter((key) => !(key in p.arguments));
  return { problems, extra };
}

// ---------------------------------------------------------------------------
// Part 1: choice only

async function choose(client: Anthropic, tools: Anthropic.Beta.BetaTool[], readOnly: Set<string>, p: EvalPrompt): Promise<ChoiceResult> {
  const base = { id: p.id, role: p.role, prompt: p.prompt, expected: p.tool, widget: p.widget };
  try {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 8000,
      betas: [FALLBACK_BETA],
      fallbacks: "default",
      output_config: { effort: EFFORT },
      system: SYSTEM,
      tools,
      // Opus 5.5 refuses forced tool use; auto is what a chat app sends too.
      tool_choice: { type: "auto" },
      messages: [{ role: "user", content: p.prompt }],
    });
    addUsage(response.usage);
    const text = response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(" ").trim();
    const call = response.content.find((block): block is Anthropic.Beta.BetaToolUseBlock => block.type === "tool_use");
    if (response.stop_reason === "refusal") {
      return { ...base, chose: null, arguments: null, argumentProblems: [], extraArguments: [], outcome: "error", model: response.model, text: "refused" };
    }
    if (!call) {
      const outcome: Outcome = p.may_ask_first ? "pass (asked first)" : "no tool";
      return { ...base, chose: null, arguments: null, argumentProblems: [], extraArguments: [], outcome, model: response.model, text };
    }
    const actual = (call.input ?? {}) as Record<string, unknown>;
    const { problems, extra } = compareArguments(p, actual);
    let outcome: Outcome;
    if (call.name === p.tool) outcome = problems.length === 0 ? "pass" : "wrong arguments";
    else if (p.also?.includes(call.name)) outcome = "pass (also)";
    // Before a write, reading first (the draft, the settings) is careful,
    // not confused: the write would come next, after this call's result.
    else if (p.may_ask_first && readOnly.has(call.name)) outcome = "pass (looked first)";
    else outcome = "wrong tool";
    // The arguments of an "also" tool are a different shape: not compared.
    const argumentProblems = call.name === p.tool ? problems : [];
    const extraArguments = call.name === p.tool ? extra : [];
    return { ...base, chose: call.name, arguments: actual, argumentProblems, extraArguments, outcome, model: response.model, text };
  } catch (error) {
    return { ...base, chose: null, arguments: null, argumentProblems: [], extraArguments: [], outcome: "error", model: MODEL, text: describe(error) };
  }
}

// ---------------------------------------------------------------------------
// Part 2: through the MCP connector, read-only tools only

async function viaConnector(client: Anthropic, connection: EvalConnection, readOnly: string[], p: EvalPrompt): Promise<ConnectorResult> {
  const base = { id: p.id, prompt: p.prompt, expected: p.tool };
  try {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: [MCP_BETA, FALLBACK_BETA],
      fallbacks: "default",
      output_config: { effort: EFFORT },
      system: SYSTEM,
      mcp_servers: [{ type: "url", url: `${connection.server}/mcp`, name: "stockroom", authorization_token: connection.token }],
      tools: [
        {
          type: "mcp_toolset",
          mcp_server_name: "stockroom",
          // Allow-list: every tool off, then only the read-only ones on.
          default_config: { enabled: false },
          configs: Object.fromEntries(readOnly.map((name) => [name, { enabled: true }])),
        },
      ],
      messages: [{ role: "user", content: p.prompt }],
    });
    addUsage(response.usage);
    const calls = response.content.filter((block): block is Anthropic.Beta.BetaMCPToolUseBlock => block.type === "mcp_tool_use");
    const results = response.content.filter((block): block is Anthropic.Beta.BetaMCPToolResultBlock => block.type === "mcp_tool_result");
    const answer = response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(" ").trim();
    const called = calls.map((call) => call.name);
    const toolErrors = results.filter((result) => result.is_error).length;
    let outcome: ConnectorResult["outcome"];
    if (response.stop_reason === "refusal") outcome = "error";
    else if (called.length === 0) outcome = "no tool";
    else if (toolErrors > 0) outcome = "tool error";
    else if (called.includes(p.tool)) outcome = "pass";
    else if (called.some((name) => p.also?.includes(name))) outcome = "pass (also)";
    else outcome = "wrong tool";
    return { ...base, called, toolErrors, answered: answer.length > 0, outcome, model: response.model, answer };
  } catch (error) {
    return { ...base, called: [], toolErrors: 0, answered: false, outcome: "error", model: MODEL, answer: describe(error) };
  }
}

// ---------------------------------------------------------------------------

function describe(error: unknown): string {
  if (error instanceof Anthropic.APIError) return `API error ${error.status ?? ""}: ${error.message}`.slice(0, 300);
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

// Runs `work` over the items, a few at a time, keeping their order.
async function inBatches<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
      process.stdout.write(".");
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));
  process.stdout.write("\n");
  return results;
}

const cell = (value: string): string => value.replace(/\|/g, "\\|").replace(/\n/g, " ");

function choiceTable(results: ChoiceResult[]): string {
  const rows = results.map((r) => {
    const chose = r.chose ?? (r.outcome === "error" ? "(error)" : "(no tool)");
    const notes = [...r.argumentProblems, ...(r.extraArguments.length ? [`extra: ${r.extraArguments.join(", ")}`] : [])].join("; ");
    return `| ${r.id} | ${r.role} | ${cell(r.prompt)} | ${r.expected} | ${chose} | ${r.widget ?? "-"} | **${r.outcome}** | ${cell(notes || (r.chose ? "" : r.text.slice(0, 120)))} |`;
  });
  return ["| Id | Who | Prompt | Expected | Chose | Widget | Result | Notes |", "| --- | --- | --- | --- | --- | --- | --- | --- |", ...rows].join("\n");
}

function connectorTable(results: ConnectorResult[]): string {
  const rows = results.map(
    (r) =>
      `| ${r.id} | ${cell(r.prompt)} | ${r.expected} | ${r.called.join(", ") || "-"} | ${r.toolErrors} | **${r.outcome}** | ${cell(r.answer.slice(0, 140))} |`,
  );
  return ["| Id | Prompt | Expected | Called | Tool errors | Result | Answer (start) |", "| --- | --- | --- | --- | --- | --- | --- |", ...rows].join("\n");
}

function tally<T extends { outcome: string }>(results: T[]): string {
  const counts = new Map<string, number>();
  for (const r of results) counts.set(r.outcome, (counts.get(r.outcome) ?? 0) + 1);
  return [...counts].map(([outcome, n]) => `${outcome}: ${n}`).join(", ");
}

const passed = (outcome: string): boolean => outcome.startsWith("pass");

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const part = argv.includes("--part") ? argv[argv.indexOf("--part") + 1] : "all";
  if (!["all", "choice", "connector"].includes(part ?? "")) throw new Error("--part is choice, connector or all");
  const only = argv.includes("--only") ? new Set((argv[argv.indexOf("--only") + 1] ?? "").split(",")) : null;
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not set in .dev.vars.");

  const { prompts: all } = JSON.parse(await readFile(new URL("../evals/tool-choice.json", import.meta.url), "utf8")) as { prompts: EvalPrompt[] };
  const prompts = only ? all.filter((p) => only.has(p.id)) : all;

  const connection = await connectFromEnv();
  const mcpTools = await listTools(connection);
  checkEvalSet(all, mcpTools);
  const readOnly = mcpTools.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name);
  const readOnlySet = new Set(readOnly);
  console.log(`${mcpTools.length} tools on ${new URL(connection.server).hostname} (${readOnly.length} read-only); ${prompts.length} prompts; model ${MODEL}.`);

  const client = new Anthropic();
  const started = new Date().toISOString();
  let choice: ChoiceResult[] = [];
  let connector: ConnectorResult[] = [];

  if (part === "all" || part === "choice") {
    const tools = apiTools(mcpTools);
    process.stdout.write("Choice only ");
    // The first request writes the cache; the rest read it.
    const [first, ...rest] = prompts;
    if (first) choice = [await choose(client, tools, readOnlySet, first), ...(await inBatches(rest, (p) => choose(client, tools, readOnlySet, p)))];
    console.log(`Choice only: ${choice.filter((r) => passed(r.outcome)).length} of ${choice.length} passed (${tally(choice)}).`);
  }
  if (part === "all" || part === "connector") {
    const runs = prompts.filter((p) => p.connector);
    process.stdout.write("Connector ");
    connector = await inBatches(runs, (p) => viaConnector(client, connection, readOnly, p));
    console.log(`Connector: ${connector.filter((r) => passed(r.outcome)).length} of ${connector.length} passed (${tally(connector)}).`);
  }

  // With --only, the other prompts keep their results from the last run, so
  // results.md always covers the whole eval set.
  const previousRuns: string[] = [];
  if (only) {
    const previous = JSON.parse(await readFile(new URL("../evals/results.json", import.meta.url), "utf8").catch(() => "{}")) as {
      started?: string;
      choice?: ChoiceResult[];
      connector?: ConnectorResult[];
    };
    const merge = <T extends { id: string }>(old: T[] | undefined, fresh: T[], ids: string[]): T[] =>
      ids.flatMap((id) => {
        const found = fresh.find((r) => r.id === id) ?? old?.find((r) => r.id === id);
        return found ? [found] : [];
      });
    choice = merge(previous.choice, choice, all.map((p) => p.id));
    connector = merge(previous.connector, connector, all.filter((p) => p.connector).map((p) => p.id));
    if (previous.started) previousRuns.push(previous.started);
  }
  const spent = cost();
  const lines = [
    "# Eval results",
    "",
    `Written by \`npm run evals\` on ${started.slice(0, 16).replace("T", " ")} UTC${only ? ` (rerunning only ${[...only].join(", ")}; the other results are from ${previousRuns[0]?.slice(0, 16).replace("T", " ") ?? "the last run"} UTC)` : ""}: model \`${MODEL}\` (effort ${EFFORT}), server \`${new URL(connection.server).hostname}\`, ${mcpTools.length} tools. Cost of this run: about US$${spent.toFixed(2)} (${usage.input + usage.cacheRead + usage.cacheWrite} input tokens, ${usage.cacheRead} of them from the cache, and ${usage.output} output tokens).`,
    "",
    "Results: **pass** is the expected tool with the expected arguments; **pass (also)** is another tool the eval set accepts, which marks an overlap to review; **pass (asked first)** means the model asked the user before a write, and **pass (looked first)** that it called a read-only tool first (the draft, the settings) before a write; both are also right. The manual pass in claude.ai, Claude Desktop and ChatGPT is recorded separately in `evals/manual-pass.md`.",
    "",
  ];
  if (choice.length > 0) {
    lines.push(`## Part 1: choice only (${choice.filter((r) => passed(r.outcome)).length} of ${choice.length} passed)`, "", tally(choice), "", choiceTable(choice), "");
  }
  if (connector.length > 0) {
    lines.push(
      `## Part 2: through the MCP connector, read-only tools only (${connector.filter((r) => passed(r.outcome)).length} of ${connector.length} passed)`,
      "",
      tally(connector),
      "",
      connectorTable(connector),
      "",
    );
  }
  await writeFile(new URL("../evals/results.md", import.meta.url), lines.join("\n"));
  await writeFile(
    new URL("../evals/results.json", import.meta.url),
    JSON.stringify({ started, model: MODEL, effort: EFFORT, server: connection.server, usage, costUsd: Number(spent.toFixed(4)), choice, connector }, null, 2) + "\n",
  );
  console.log(`Wrote evals/results.md and evals/results.json. Cost: about US$${spent.toFixed(2)}.`);
}

main().catch((error: unknown) => {
  console.error(describe(error));
  process.exitCode = 1;
});
