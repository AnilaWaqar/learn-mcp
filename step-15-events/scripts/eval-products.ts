// Measures find_products on evals/products.json two ways, to decide (and keep
// checking) whether search by words belongs beside search by meaning:
//
//   meaning only   the top three by meaning that pass the product threshold
//   hybrid         plus any product whose name contains a code from the
//                  question (productCodes in src/retrieval.ts), first
//
//   npm run eval:products
//
// A question passes if the expected product is in the top three, or, for an
// "abstain" question, if nothing comes back. The product descriptions are read
// from the demo company on step-15-dev (DATABASE_URL in .dev.vars); the
// questions and descriptions are embedded in memory with the script embedder
// (bge-m3 unless EMBEDDINGS=test), so the numbers match the server's.
//
// This file runs in Node, never in the Worker.
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { cosineSimilarity } from "../src/embed.ts";
import { PRODUCT_THRESHOLD, productCodes, thresholdFor } from "../src/retrieval.ts";
import { DEMO_ORG } from "../src/seed-sql.ts";
import { scriptEmbedder } from "./embedder.ts";

interface Question {
  question: string;
  expect: string; // a product name, or "abstain"
  kind: string;
}

async function main(): Promise<void> {
  const { questions } = JSON.parse(await readFile(new URL("../evals/products.json", import.meta.url), "utf8")) as {
    questions: Question[];
  };
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set: this eval reads the demo catalog from step-15-dev.");
  const sql = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
  let products: { name: string; description: string }[];
  try {
    products = await sql`
      SELECT name, description FROM public.products
      WHERE org_id = ${DEMO_ORG} AND description IS NOT NULL ORDER BY name`;
  } finally {
    await sql.end();
  }

  const { embedder, via, close } = await scriptEmbedder();
  let productVectors: number[][];
  let questionVectors: number[][];
  try {
    console.log(`Embedding ${products.length} products and ${questions.length} questions with ${embedder.model} (${via})...`);
    // The same text the server embeds for a product (src/policy-store.ts).
    productVectors = await embedder.embed(products.map((product) => `${product.name}: ${product.description}`));
    questionVectors = await embedder.embed(questions.map((item) => item.question));
  } finally {
    await close();
  }
  const threshold = thresholdFor(PRODUCT_THRESHOLD, embedder.model);

  const totals = { meaning: 0, hybrid: 0 };
  console.log(`\nThreshold ${threshold}\n`);
  for (const [index, item] of questions.entries()) {
    const ranked = products
      .map((product, at) => ({ name: product.name, similarity: cosineSimilarity(questionVectors[index]!, productVectors[at]!) }))
      .sort((a, b) => b.similarity - a.similarity);
    const meaning = ranked.slice(0, 3).filter((hit) => hit.similarity >= threshold).map((hit) => hit.name);
    const codes = productCodes(item.question);
    const byCode = products
      .filter((product) => codes.some((code) => product.name.toLowerCase().includes(code)))
      .map((product) => product.name);
    const hybrid = [...new Set([...byCode, ...meaning])].slice(0, 3);

    const passes = (names: string[]) => (item.expect === "abstain" ? names.length === 0 : names.includes(item.expect));
    const verdict = { meaning: passes(meaning), hybrid: passes(hybrid) };
    if (verdict.meaning) totals.meaning++;
    if (verdict.hybrid) totals.hybrid++;
    const best = ranked[0]!;
    console.log(`[${item.kind}] ${item.question}  (want ${item.expect})`);
    console.log(`    meaning only: ${verdict.meaning ? "PASS" : "FAIL"}  ${meaning.join(", ") || "abstained"}   (nearest: ${best.name} ${best.similarity.toFixed(3)})`);
    console.log(`    hybrid:       ${verdict.hybrid ? "PASS" : "FAIL"}  ${hybrid.join(", ") || "abstained"}${codes.length ? `   (codes: ${codes.join(", ")})` : ""}`);
  }
  console.log(`\nMeaning only: ${totals.meaning} of ${questions.length}`);
  console.log(`Hybrid:       ${totals.hybrid} of ${questions.length}`);
  if (totals.hybrid < totals.meaning) {
    console.error("\nHybrid is WORSE than meaning alone on this set: remove it (book lesson 19.14).");
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
