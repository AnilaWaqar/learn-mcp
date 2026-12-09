// Runs the retrieval question set (evals/retrieval.json) and reports
// found-in-the-top-three and correct abstentions (book lesson 19.16):
//
//   npm run eval:retrieval                      bge-m3 (your wrangler login, or the API token in .dev.vars)
//   $env:EMBEDDINGS="test"; npm run eval:retrieval     the offline test embedder (what CI runs)
//
// Options:
//   --sweep              also score every threshold from 0.30 to 0.80, to choose one
//   --threshold 0.55     score at this threshold instead of the one in src/retrieval.ts
//   --update-baseline    save today's numbers as the bar for this model
//
// It FAILS (exit code 1) if either number is below the baseline saved for
// the model in evals/baseline.json. That's how a change that makes retrieval
// worse (a new splitter, a new model, a threshold, a reworded policy) stops
// the build before a user sees a wrong citation.
//
// No database: it searches each company's policy files in memory, exactly as
// the server would (src/retrieval-eval.ts).
//
// This file runs in Node, never in the Worker.
import { readFile, readdir, writeFile } from "node:fs/promises";
import { POLICY_THRESHOLD, thresholdFor } from "../src/retrieval.ts";
import { embedSet, score, type EvalQuestion, type EvalReport, type PolicySets } from "../src/retrieval-eval.ts";
import { splitPolicy } from "../src/policy-text.ts";
import { scriptEmbedder } from "./embedder.ts";

const ROOT = new URL("../", import.meta.url);
const BASELINE = new URL("evals/baseline.json", ROOT);

type Baseline = Record<string, { threshold: number; found: number; abstained: number; of: string }>;

async function readPolicies(): Promise<PolicySets> {
  const sets: PolicySets = {};
  for (const company of (await readdir(new URL("policies/", ROOT))).sort()) {
    sets[company] = {};
    const folder = new URL(`policies/${company}/`, ROOT);
    for (const file of (await readdir(folder)).filter((name) => name.endsWith(".md")).sort()) {
      sets[company][file.replace(/\.md$/, "")] = splitPolicy(await readFile(new URL(file, folder), "utf8"));
    }
  }
  return sets;
}

function print(report: EvalReport): void {
  console.log(`\nModel ${report.model}, threshold ${report.threshold}\n`);
  for (const result of report.results) {
    const want = result.expect === "abstain" ? "abstain" : result.expect.map((e) => `${e.document}:${e.line}`).join(" or ");
    const got = result.returned.length ? result.returned.map((hit) => `${hit.document}:${hit.line} ${hit.similarity}`).join(", ") : "abstained";
    console.log(`${result.pass ? "PASS" : "FAIL"}  [${result.company}] ${result.question}`);
    console.log(`        want ${want}; got ${got}`);
    if (!result.pass && result.nearest.length) {
      console.log(`        nearest before the threshold: ${result.nearest.map((hit) => `${hit.document}:${hit.line} ${hit.similarity}`).join(", ")}`);
    }
  }
  console.log(`\nFound in the top three: ${report.found.passed} of ${report.found.total}`);
  console.log(`Abstained correctly:    ${report.abstained.passed} of ${report.abstained.total}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sweep = args.includes("--sweep");
  const update = args.includes("--update-baseline");
  const thresholdArg = args.indexOf("--threshold");

  const { questions } = JSON.parse(await readFile(new URL("evals/retrieval.json", ROOT), "utf8")) as { questions: EvalQuestion[] };
  const sets = await readPolicies();
  const { embedder, via, close } = await scriptEmbedder();
  let embedded;
  try {
    console.log(`Embedding ${questions.length} questions and the policies of ${Object.keys(sets).join(" and ")} with ${embedder.model} (${via})...`);
    embedded = await embedSet(embedder, sets, questions);
  } finally {
    await close();
  }

  if (sweep) {
    console.log("\nThreshold  found  abstained");
    for (let step = 30; step <= 80; step += 5) {
      const report = score(embedded, step / 100);
      console.log(
        `  ${(step / 100).toFixed(2)}     ${report.found.passed}/${report.found.total}    ${report.abstained.passed}/${report.abstained.total}`,
      );
    }
  }

  const threshold = thresholdArg >= 0 ? Number(args[thresholdArg + 1]) : thresholdFor(POLICY_THRESHOLD, embedder.model);
  if (!Number.isFinite(threshold)) throw new Error("--threshold needs a number, e.g. --threshold 0.55");
  const report = score(embedded, threshold);
  print(report);

  const baseline: Baseline = JSON.parse(await readFile(BASELINE, "utf8").catch(() => "{}"));
  if (update) {
    baseline[embedder.model] = {
      threshold,
      found: report.found.passed,
      abstained: report.abstained.passed,
      of: `${report.found.total} answerable, ${report.abstained.total} off-topic`,
    };
    await writeFile(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
    console.log(`\nSaved as the baseline for ${embedder.model} in evals/baseline.json.`);
    return;
  }

  const bar = baseline[embedder.model];
  const failures: string[] = [];
  if (!bar) {
    if (report.found.passed < report.found.total || report.abstained.passed < report.abstained.total) {
      failures.push(`there's no baseline for ${embedder.model}, so every question must pass`);
    }
  } else {
    if (report.found.passed < bar.found) failures.push(`found in the top three dropped from ${bar.found} to ${report.found.passed}`);
    if (report.abstained.passed < bar.abstained) failures.push(`correct abstentions dropped from ${bar.abstained} to ${report.abstained.passed}`);
  }
  if (failures.length) {
    console.error(`\nFAILED: ${failures.join("; ")}.`);
    process.exitCode = 1;
  } else {
    console.log(`\nOK: at or above the baseline${bar ? ` (${bar.found} found, ${bar.abstained} abstained)` : ""}.`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
