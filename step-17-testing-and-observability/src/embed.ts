// Embeddings: turning text into 1,024 numbers so that texts with similar
// meaning get similar numbers (book lesson 19.13, field guide F4).
//
// THE RULE THAT MATTERS MOST: a question and the passages it is compared with
// must be embedded by the SAME model. Each model puts meaning in its own
// places: in one model "discount" might push number 17 up, in another number
// 803. Comparing a bge-m3 question with passages from another model is like
// comparing map coordinates from two different maps: the arithmetic works, the
// answer means nothing. That's why every stored embedding records its model,
// and a search only compares rows made by the model it is using.
//
// Two embedders, one interface:
// - bge-m3 on Workers AI, the real model. Inside the Worker it runs through
//   the AI binding; from Node (npm run embed) through Cloudflare's REST API.
// - test-lexicon-v1, a stand-in for unit tests and CI: deterministic, offline,
//   and free. It is NOT a model. It checks the wiring (which company's rows
//   come back, citations, the threshold), not the quality of the search.
//
// Shared by the Worker and the Node scripts, so it uses only fetch and plain
// TypeScript.

export const DIMENSIONS = 1024;
export const BGE_M3 = "@cf/baai/bge-m3";
export const TEST_MODEL = "test-lexicon-v1";

export interface Embedder {
  // Stored with every embedding, and used to read back only matching rows.
  readonly model: string;
  // One vector per text, in the same order.
  embed(texts: readonly string[]): Promise<number[][]>;
}

// Workers AI accepts a list of texts per call. Sending them in batches keeps
// each request small; 50 short rules is well inside the model's input limit.
const BATCH_SIZE = 50;

// FAIL LOUDLY unless every vector is exactly what the vector(1024) column
// expects. Cloudflare's model page doesn't state the size, so it is checked
// here rather than trusted: a model swap or an API change shows up as a clear
// error, not as a database error halfway through a load, or as wrong results.
export function checkVectors(vectors: unknown, expectedCount: number, model: string): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(
      `${model} returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${expectedCount} texts.`,
    );
  }
  vectors.forEach((vector, index) => {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS) {
      throw new Error(
        `${model} returned a vector of ${Array.isArray(vector) ? vector.length : "no"} numbers for text ${index + 1}; ` +
          `the vector(${DIMENSIONS}) column needs exactly ${DIMENSIONS}.`,
      );
    }
    if (!vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
      throw new Error(`${model} returned a vector with a value that isn't a finite number for text ${index + 1}.`);
    }
  });
  return vectors as number[][];
}

async function inBatches(
  texts: readonly string[],
  model: string,
  embedBatch: (batch: string[]) => Promise<unknown>,
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += BATCH_SIZE) {
    const batch = texts.slice(start, start + BATCH_SIZE);
    vectors.push(...checkVectors(await embedBatch(batch), batch.length, model));
  }
  return vectors;
}

// ---------------------------------------------------------------------------
// bge-m3 through the Worker's AI binding.

export function workersAiEmbedder(ai: Ai): Embedder {
  return {
    model: BGE_M3,
    embed: (texts) =>
      inBatches(texts, BGE_M3, async (batch) => {
        const output = await ai.run(BGE_M3, { text: batch });
        // The embedding form of the reply is { shape: [n, 1024], data: [[...], ...] }.
        return "data" in output ? output.data : undefined;
      }),
  };
}

// bge-m3 from outside the Worker (npm run embed, the retrieval eval), through
// Cloudflare's REST API. The token needs Workers AI permission and lives in
// .dev.vars, never in git.
export function restEmbedder(accountId: string, apiToken: string): Embedder {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${BGE_M3}`;
  return {
    model: BGE_M3,
    embed: (texts) =>
      inBatches(texts, BGE_M3, async (batch) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        const body = (await response.json().catch(() => null)) as {
          success?: boolean;
          result?: { data?: unknown };
          errors?: { message?: string }[];
        } | null;
        if (!response.ok || !body?.success) {
          const reason = body?.errors?.map((error) => error.message).join("; ") || response.statusText;
          throw new Error(`Workers AI refused the request (HTTP ${response.status}): ${reason}`);
        }
        return body.result?.data;
      }),
  };
}

// ---------------------------------------------------------------------------
// test-lexicon-v1: the offline stand-in.
//
// It turns each word into a "concept" (a short, fixed list maps synonyms
// together, so "client" and "customer", or "PO" and "purchase order", count
// as the same thing), gives every concept a fixed position among the 1,024
// numbers, and counts. Texts that share concepts point the same way, so their
// cosine similarity is high; texts with nothing in common score near zero.
// Same input, same numbers, every time, with no network.

const STOP_WORDS = new Set(
  (
    "a an and are as at be been but by can could do does did for from has have " +
    "how i if in into is it its may me might must my no not of on or our shall " +
    "should so than that the their them then there these they this to up us " +
    "was we what when where which who will with would you your"
  ).split(" "),
);

// word -> concept. Words not listed are their own concept.
const LEXICON: Record<string, string> = {
  // customers
  client: "customer", buyer: "customer", account: "customer", customers: "customer",
  // discounts
  discounts: "discount", markdown: "discount", reduction: "discount", "off": "discount", cheaper: "discount",
  percent: "percent", "%": "percent", pct: "percent",
  // approval
  approve: "approval", approved: "approval", approves: "approval", authorise: "approval", authorize: "approval",
  "sign-off": "approval", signoff: "approval", permission: "approval", allowed: "allow", allows: "allow",
  manager: "manager", boss: "manager", supervisor: "manager", lead: "manager",
  // returns
  returns: "return", returned: "return", refund: "return", refunds: "return", exchange: "return", back: "return",
  opened: "opened", unsealed: "opened", used: "opened", open: "opened",
  faulty: "faulty", broken: "faulty", damaged: "faulty", defective: "faulty",
  restocking: "restock", restock: "restock", fee: "fee", charge: "fee", charged: "fee",
  // credit and payment
  invoice: "invoice", invoices: "invoice", bill: "invoice",
  pay: "payment", paid: "payment", paying: "payment", payment: "payment", payments: "payment",
  terms: "terms", credit: "credit", limit: "limit", late: "late", overdue: "late", interest: "interest",
  po: "purchase-order", purchase: "purchase-order", order: "order", orders: "order",
  days: "day", day: "day", weeks: "week", week: "week",
  new: "new", first: "new",
};

// Very light stemming: "rules" -> "rule", "policies" -> "policy".
function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

export function concepts(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/%/g, " % ")
    .split(/[^a-z0-9%-]+/)
    // Drop filler words, bare numbers, and the single letters left by
    // apostrophes ("can't" -> "can", "t"; "customer's" -> "customer", "s").
    .filter((word) => (word.length > 1 || word === "%") && !STOP_WORDS.has(word) && !/^\d+$/.test(word));
  return words.map((word) => LEXICON[word] ?? LEXICON[stem(word)] ?? stem(word));
}

// FNV-1a: a tiny, well-known hash, so each concept always lands on the same
// positions (in TypeScript here and in any other language). `seed` gives a
// second, independent position for the same concept.
function position(concept: string, seed: number): number {
  let hash = 0x811c9dc5 ^ seed;
  for (let index = 0; index < concept.length; index++) {
    hash ^= concept.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % (DIMENSIONS - 1); // the last position is kept for the constant below
}

// Each concept adds half its weight at two independent positions. Two
// different words sometimes land on the same position (a "collision"; with
// 1,023 positions it happens). With one position, a single collision made
// "What will the weather be like?" look 35% like a rule about approvals.
// With two, a collision only shares one half, while a real match shares both.
const HALF = Math.SQRT1_2;

export function testVector(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  // A small constant in the last position, so even a text with no known
  // words has a direction (cosine of an all-zero vector is undefined). It
  // adds almost nothing to the similarity of real texts.
  vector[DIMENSIONS - 1] = 0.05;
  for (const concept of concepts(text)) {
    vector[position(concept, 0)]! += HALF;
    vector[position(concept, 0x9e3779b9)]! += HALF;
  }
  const length = Math.hypot(...vector);
  return vector.map((value) => value / length);
}

export const testEmbedder: Embedder = {
  model: TEST_MODEL,
  embed: async (texts) => checkVectors(texts.map(testVector), texts.length, TEST_MODEL),
};

// ---------------------------------------------------------------------------

// The embedder the Worker uses: the test one when EMBEDDINGS is "test" (the
// tests set it), bge-m3 otherwise.
export function embedderFor(env: { AI: Ai; EMBEDDINGS?: string }): Embedder {
  return String(env.EMBEDDINGS) === "test" ? testEmbedder : workersAiEmbedder(env.AI);
}

// pgvector's text form, '[0.1,0.2,...]', passed as a query parameter and cast
// with ::vector in SQL.
export function toSql(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}

// Cosine similarity, for the retrieval eval that runs without a database. The
// database computes the same thing as 1 - (a <=> b).
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let lengthA = 0;
  let lengthB = 0;
  for (let index = 0; index < a.length; index++) {
    dot += a[index]! * b[index]!;
    lengthA += a[index]! * a[index]!;
    lengthB += b[index]! * b[index]!;
  }
  return dot / (Math.sqrt(lengthA) * Math.sqrt(lengthB));
}
