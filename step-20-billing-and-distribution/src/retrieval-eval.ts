// Measuring retrieval (book lesson 19.16): run the fixed question set
// (evals/retrieval.json) and count
//   - found in the top three: for each answerable question, did one of its
//     expected passages come back among the three nearest that pass the
//     threshold?
//   - abstained correctly: for each off-topic question, did nothing pass?
//
// It does the same thing the search does (one passage per rule, the same
// embedder, cosine similarity, the top three, the same threshold) in memory,
// so it needs no database: CI runs it with the offline test embedder, and
// `npm run eval:retrieval` with bge-m3. Each company's questions are searched
// only among that company's passages, as in the server.
//
// Shared by scripts/eval-retrieval.ts and test/retrieval-eval.test.ts.
import { cosineSimilarity, type Embedder } from "./embed.ts";
import { embeddingText, type PolicyDocument } from "./policy-text.ts";

export interface EvalQuestion {
  company: string;
  question: string;
  expect: { document: string; line: number }[] | "abstain";
  why?: string;
}

// company -> document id -> its passages
export type PolicySets = Record<string, Record<string, PolicyDocument>>;

export interface QuestionResult extends EvalQuestion {
  // The three nearest passages, before the threshold, best first.
  nearest: { document: string; line: number; similarity: number }[];
  // Of those, the ones at or above the threshold: what the tool would return.
  returned: { document: string; line: number; similarity: number }[];
  pass: boolean;
}

export interface EvalReport {
  model: string;
  threshold: number;
  results: QuestionResult[];
  found: { passed: number; total: number }; // answerable questions
  abstained: { passed: number; total: number }; // off-topic questions
}

interface Embedded {
  document: string;
  line: number;
  vector: number[];
}

// Embeds every passage and question once, so several thresholds can be
// scored without calling the model again.
export interface EmbeddedSet {
  model: string;
  passages: Record<string, Embedded[]>; // by company
  questions: { item: EvalQuestion; vector: number[] }[];
}

export async function embedSet(embedder: Embedder, sets: PolicySets, questions: EvalQuestion[]): Promise<EmbeddedSet> {
  const passages: Record<string, Embedded[]> = {};
  for (const [company, documents] of Object.entries(sets)) {
    const flat = Object.entries(documents).flatMap(([document, { title, passages: rules }]) =>
      rules.map((rule) => ({ document, line: rule.line, text: embeddingText(title, rule) })),
    );
    const vectors = await embedder.embed(flat.map((rule) => rule.text));
    passages[company] = flat.map((rule, index) => ({ document: rule.document, line: rule.line, vector: vectors[index]! }));
  }
  for (const question of questions) {
    if (!passages[question.company]) throw new Error(`No policies for company "${question.company}".`);
  }
  const questionVectors = await embedder.embed(questions.map((item) => item.question));
  return {
    model: embedder.model,
    passages,
    questions: questions.map((item, index) => ({ item, vector: questionVectors[index]! })),
  };
}

const round = (value: number) => Math.round(value * 1000) / 1000;

export function score(set: EmbeddedSet, threshold: number, top = 3): EvalReport {
  const results = set.questions.map(({ item, vector }): QuestionResult => {
    const nearest = set.passages[item.company]!
      .map((passage) => ({ document: passage.document, line: passage.line, similarity: cosineSimilarity(vector, passage.vector) }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, top)
      .map((hit) => ({ ...hit, similarity: round(hit.similarity) }));
    const returned = nearest.filter((hit) => hit.similarity >= threshold);
    const pass =
      item.expect === "abstain"
        ? returned.length === 0
        : returned.some((hit) => (item.expect as { document: string; line: number }[]).some(
            (want) => want.document === hit.document && want.line === hit.line,
          ));
    return { ...item, nearest, returned, pass };
  });
  const answerable = results.filter((result) => result.expect !== "abstain");
  const offTopic = results.filter((result) => result.expect === "abstain");
  return {
    model: set.model,
    threshold,
    results,
    found: { passed: answerable.filter((result) => result.pass).length, total: answerable.length },
    abstained: { passed: offTopic.filter((result) => result.pass).length, total: offTopic.length },
  };
}
