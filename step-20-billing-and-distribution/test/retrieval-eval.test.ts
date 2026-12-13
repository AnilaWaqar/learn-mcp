import { describe, expect, it } from "vitest";
import baseline from "../evals/baseline.json";
import questionSet from "../evals/retrieval.json";
import { testEmbedder } from "../src/embed";
import { splitPolicy } from "../src/policy-text";
import { POLICY_THRESHOLD, thresholdFor } from "../src/retrieval";
import { embedSet, score, type EvalQuestion, type PolicySets } from "../src/retrieval-eval";

// The retrieval question set, run on every `npm test` with the offline test
// embedder (the same check CI runs with npm run eval:retrieval). It fails if
// found-in-the-top-three or correct abstentions drop below the baseline saved
// for the test embedder in evals/baseline.json. bge-m3's own numbers (10 of
// 10, 2 of 2) are checked with `npm run eval:retrieval`, which calls the model.

const FILES = import.meta.glob("../policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

function policies(): PolicySets {
  const sets: PolicySets = {};
  for (const [path, text] of Object.entries(FILES)) {
    const [, , company, file] = path.split("/");
    (sets[company!] ??= {})[file!.replace(/\.md$/, "")] = splitPolicy(text);
  }
  return sets;
}

describe("the retrieval question set (test embedder)", () => {
  it("has twelve questions, six per company: five answerable and one that must abstain", () => {
    const questions = questionSet.questions as EvalQuestion[];
    expect(questions).toHaveLength(12);
    for (const company of ["harbor", "summit"]) {
      const mine = questions.filter((question) => question.company === company);
      expect(mine).toHaveLength(6);
      expect(mine.filter((question) => question.expect === "abstain")).toHaveLength(1);
    }
  });

  it("points every expected answer at a real rule", () => {
    const sets = policies();
    for (const question of questionSet.questions as EvalQuestion[]) {
      if (question.expect === "abstain") continue;
      for (const want of question.expect) {
        const lines = sets[question.company]![want.document]!.passages.map((passage) => passage.line);
        expect(lines, `${question.question} -> ${want.document}:${want.line}`).toContain(want.line);
      }
    }
  });

  it("stays at or above the baseline for found-in-the-top-three and abstentions", async () => {
    const set = await embedSet(testEmbedder, policies(), questionSet.questions as EvalQuestion[]);
    const report = score(set, thresholdFor(POLICY_THRESHOLD, testEmbedder.model));
    const bar = (baseline as Record<string, { found: number; abstained: number }>)[testEmbedder.model]!;
    expect(report.found.passed, "found in the top three").toBeGreaterThanOrEqual(bar.found);
    expect(report.abstained.passed, "abstained correctly").toBeGreaterThanOrEqual(bar.abstained);
  });
});
