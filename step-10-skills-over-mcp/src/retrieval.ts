// Search by meaning (book lessons 19.13 to 19.15): the SQL behind
// search_sales_policy and find_products.
//
// Every function takes a transaction from forTenant, so the company is
// already set and row-level security already limits the rows. The queries
// ALSO filter by org_id: two guards, as everywhere else in this server.
//
// The shape of a nearest-neighbour query, and why:
//   ORDER BY embedding <=> $question LIMIT 3
// `<=>` is pgvector's cosine distance: 0 means pointing the same way (same
// meaning), 1 unrelated, 2 opposite. Ordering by the distance itself, with a
// LIMIT, is the form a vector index can serve later (prompt 8). Similarity,
// 1 - distance, is computed for the reply but never used to sort.
import type { Tx } from "./db";
import { BGE_M3, TEST_MODEL, toSql } from "./embed.ts";

// THE THRESHOLD: the lowest similarity a result may have. Below it, the
// search abstains rather than offer the closest wrong rule. Each model needs
// its own, because each spreads its similarities differently: the book uses
// 0.3 for its test embedder and starts bge-m3 at 0.5, then sets it from the
// question set (evals/retrieval.json).
//
// bge-m3: 0.525, set from the question set on 2026-12-01 (NOTES.md, prompt
// 7). The weakest right answer scored 0.538 and the strongest off-topic
// question 0.513, so 0.525 sits between them. The gap is narrow: bge-m3 puts
// most sales-ish text between 0.5 and 0.75. Re-run `npm run eval:retrieval
// -- --sweep` whenever the policies, the questions or the model change.
export const POLICY_THRESHOLD: Record<string, number> = { [BGE_M3]: 0.525, [TEST_MODEL]: 0.3 };
// Products, bge-m3: 0.5, checked on 2026-12-01 against the demo catalog.
// Requests for products it has scored 0.59 to 0.76 (desk lamp, laptop stand,
// USB-C cable, 15in sleeve, desk organizer); requests for products it doesn't
// have scored 0.466 (vaccine cooler) and 0.459 (forklift). The one right
// answer below 0.5 was "the A5 one" (0.471), a product CODE, which search by
// words now finds instead (productCodes below).
export const PRODUCT_THRESHOLD: Record<string, number> = { [BGE_M3]: 0.5, [TEST_MODEL]: 0.3 };

export const POLICY_RESULTS = 3;

export interface PolicyPassage {
  document_id: string;
  document_title: string;
  line: number;
  text: string;
  similarity: number;
}

export interface ProductMatch {
  name: string;
  description: string;
  list_price: number;
  similarity: number;
  // How it was found: by meaning (above the threshold), or by a product code
  // in its name (see productCodes).
  matched_by: "meaning" | "code";
}

const round = (value: number) => Math.round(value * 1000) / 1000;

export function thresholdFor(table: Record<string, number>, model: string): number {
  const threshold = table[model];
  if (threshold === undefined) throw new Error(`No search threshold is set for the model ${model}.`);
  return threshold;
}

// When Postgres uses an HNSW index (migration 0011), it picks its nearest
// candidates from every company's rows and only then applies the company and
// model filter, so a company with few rows in a big shared table could get
// fewer than three results, with no error (book lesson 19.13). pgvector 0.8's
// iterative scan keeps walking the index until enough rows pass the filter.
// strict_order keeps the results exactly in distance order. Set for this
// transaction only (`true`), like the company itself. Harmless when the
// planner uses an exact scan instead, as it does at today's sizes.
async function useIterativeScan(tx: Tx): Promise<void> {
  await tx`SELECT set_config('hnsw.iterative_scan', 'strict_order', true)`;
}

// The nearest passages of the company's own documents, best first, that pass
// the threshold. Only rows embedded by `model` are compared (see src/embed.ts:
// numbers from two models can't be compared).
export async function searchPolicies(
  tx: Tx,
  orgId: string,
  question: readonly number[],
  model: string,
  limit = POLICY_RESULTS,
): Promise<{ passages: PolicyPassage[]; threshold: number }> {
  const threshold = thresholdFor(POLICY_THRESHOLD, model);
  const vector = toSql(question);
  await useIterativeScan(tx);
  const rows = await tx<{ document_id: string; title: string; line: number; content: string; similarity: number }[]>`
    SELECT p.document_id, d.title, p.line, p.content,
           1 - (p.embedding <=> ${vector}::vector) AS similarity
    FROM public.policy_passages AS p
    JOIN public.policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
    WHERE p.org_id = ${orgId} AND p.embedding_model = ${model}
    ORDER BY p.embedding <=> ${vector}::vector
    LIMIT ${limit}`;
  const passages = rows
    .filter((row) => row.similarity >= threshold)
    .map((row) => ({
      document_id: row.document_id,
      document_title: row.title,
      line: row.line,
      text: row.content,
      similarity: round(row.similarity),
    }));
  return { passages, threshold };
}

// Why a search found nothing, when it wasn't simply "not close enough": the
// company has no documents, or none embedded with this model (after a model
// change, before `npm run embed` was run again). Null when passages exist.
export async function policyCoverage(tx: Tx, orgId: string, model: string): Promise<"none" | "other-model" | null> {
  const [row] = await tx<{ total: number; this_model: number }[]>`
    SELECT count(*)::int AS total, count(*) FILTER (WHERE embedding_model = ${model})::int AS this_model
    FROM public.policy_passages WHERE org_id = ${orgId}`;
  if (!row || row.total === 0) return "none";
  return row.this_model === 0 ? "other-model" : null;
}

// PRODUCT CODES, for search by words beside search by meaning (book lesson
// 19.14). Embeddings learn meaning, not codes: on 2026-12-01 "Do we stock the
// A5 one?" found Notebook A5 by meaning at only 0.471, level with "something
// for keeping vaccines cold" (0.466), a product the catalog doesn't have, so
// no threshold could keep one and drop the other. Search by words found it
// exactly. But search by words on ordinary words ("desk", "pen") pulled in
// wrong products. So words are used only for code-like tokens: a word with a
// digit in it (A5, 15in, 1m) or a hyphen joining two parts (USB-C).
const CODE = /\b(?:[a-z]*\d[a-z0-9]*|[a-z0-9]+-[a-z0-9]+)\b/gi;

export function productCodes(text: string): string[] {
  return [...new Set((text.match(CODE) ?? []).map((code) => code.toLowerCase()))].slice(0, 5);
}

// Products closest in meaning to the query, best first, plus any product whose
// NAME contains a code from the query (matched_by "code"), which come first.
export async function findProducts(
  tx: Tx,
  orgId: string,
  query: readonly number[],
  model: string,
  limit: number,
  queryText = "",
): Promise<{ products: ProductMatch[]; threshold: number; searchable: number }> {
  const threshold = thresholdFor(PRODUCT_THRESHOLD, model);
  const vector = toSql(query);
  await useIterativeScan(tx);
  type Row = { name: string; description: string; list_price: string; similarity: number };
  const byMeaning = await tx<Row[]>`
    SELECT name, description, list_price,
           1 - (description_embedding <=> ${vector}::vector) AS similarity
    FROM public.products
    WHERE org_id = ${orgId} AND embedding_model = ${model}
    ORDER BY description_embedding <=> ${vector}::vector
    LIMIT ${limit}`;

  // Search by words, for codes only. Each code is a parameter inside an ILIKE
  // pattern (with % and _ escaped), never part of the SQL text.
  const codes = productCodes(queryText);
  const byCode = codes.length
    ? await tx<Row[]>`
        SELECT name, description, list_price,
               1 - (description_embedding <=> ${vector}::vector) AS similarity
        FROM public.products
        WHERE org_id = ${orgId} AND embedding_model = ${model}
          AND name ILIKE ANY(${codes.map((code) => `%${code.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)}::text[])
        ORDER BY name
        LIMIT ${limit}`
    : [];

  const [count] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM public.products WHERE org_id = ${orgId} AND embedding_model = ${model}`;

  const seen = new Set<string>();
  const products: ProductMatch[] = [];
  const add = (row: Row, matched_by: ProductMatch["matched_by"]) => {
    if (seen.has(row.name) || products.length >= limit) return;
    seen.add(row.name);
    products.push({
      name: row.name,
      description: row.description,
      list_price: Number(row.list_price),
      similarity: round(row.similarity),
      matched_by,
    });
  };
  for (const row of byCode) add(row, "code");
  for (const row of byMeaning) if (row.similarity >= threshold) add(row, "meaning");
  return { threshold, searchable: count?.n ?? 0, products };
}
