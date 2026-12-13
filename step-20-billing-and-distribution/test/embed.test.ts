import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  BGE_M3,
  DIMENSIONS,
  TEST_MODEL,
  checkVectors,
  concepts,
  cosineSimilarity,
  embedderFor,
  testEmbedder,
  toSql,
  workersAiEmbedder,
} from "../src/embed";
import { MAX_RULES, PolicyFormatError, splitPolicy } from "../src/policy-text";

// All offline: no network, no database, no Cloudflare account.

// The policy files, read at build time (Vite's glob import), because the
// tests run inside workerd, which has no file system.
const POLICY_FILES = import.meta.glob("../policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;
function policy(set: string, document: string): string {
  const text = POLICY_FILES[`../policies/${set}/${document}.md`];
  if (text === undefined) throw new Error(`No policies/${set}/${document}.md`);
  return text;
}

// A pretend AI binding: returns whatever the test asks for, and records calls.
function fakeAi(reply: (texts: string[]) => unknown): { ai: Ai; calls: string[][] } {
  const calls: string[][] = [];
  const ai = {
    run: async (model: string, input: { text: string[] }) => {
      expect(model).toBe(BGE_M3);
      calls.push(input.text);
      return reply(input.text);
    },
  } as unknown as Ai;
  return { ai, calls };
}
const vectorOf = (length: number, value = 0.1) => Array.from({ length }, () => value);

describe("checkVectors: fail loudly unless every vector has 1,024 numbers", () => {
  it("accepts the right number of 1,024-number vectors", () => {
    expect(checkVectors([vectorOf(DIMENSIONS), vectorOf(DIMENSIONS)], 2, "m")).toHaveLength(2);
  });

  it("refuses a vector of 1,023 numbers, naming the text and the column", () => {
    expect(() => checkVectors([vectorOf(DIMENSIONS), vectorOf(1023)], 2, "m")).toThrow(
      /vector of 1023 numbers for text 2; the vector\(1024\) column needs exactly 1024/,
    );
  });

  it("refuses too few vectors, a missing reply, and a value that isn't a number", () => {
    expect(() => checkVectors([vectorOf(DIMENSIONS)], 2, "m")).toThrow(/returned 1 vectors for 2 texts/);
    expect(() => checkVectors(undefined, 1, "m")).toThrow(/returned no vectors/);
    const withNaN = vectorOf(DIMENSIONS);
    withNaN[5] = Number.NaN;
    expect(() => checkVectors([withNaN], 1, "m")).toThrow(/isn't a finite number/);
  });
});

describe("the bge-m3 embedder (through the AI binding)", () => {
  it("sends texts to @cf/baai/bge-m3 and returns one checked vector per text", async () => {
    const { ai, calls } = fakeAi((texts) => ({ shape: [texts.length, DIMENSIONS], data: texts.map(() => vectorOf(DIMENSIONS)) }));
    const vectors = await workersAiEmbedder(ai).embed(["a", "b"]);
    expect(vectors).toHaveLength(2);
    expect(calls).toEqual([["a", "b"]]);
  });

  it("sends a long list in batches of 50", async () => {
    const { ai, calls } = fakeAi((texts) => ({ data: texts.map(() => vectorOf(DIMENSIONS)) }));
    const texts = Array.from({ length: 120 }, (_, index) => `rule ${index}`);
    expect(await workersAiEmbedder(ai).embed(texts)).toHaveLength(120);
    expect(calls.map((batch) => batch.length)).toEqual([50, 50, 20]);
  });

  it("fails loudly if the model's vectors aren't 1,024 numbers long", async () => {
    const { ai } = fakeAi((texts) => ({ data: texts.map(() => vectorOf(768)) }));
    await expect(workersAiEmbedder(ai).embed(["a"])).rejects.toThrow(/vector of 768 numbers/);
  });

  it("fails loudly on a reply with no embeddings in it", async () => {
    const { ai } = fakeAi(() => ({ request_id: "queued" }));
    await expect(workersAiEmbedder(ai).embed(["a"])).rejects.toThrow(/returned no vectors/);
  });
});

describe("the test embedder (test-lexicon-v1)", () => {
  it("is what the tests use, chosen by EMBEDDINGS=test", () => {
    expect(env.EMBEDDINGS).toBe("test");
    expect(embedderFor(env).model).toBe(TEST_MODEL);
  });

  it("makes 1,024 numbers of unit length, the same every time", async () => {
    const [first] = await testEmbedder.embed(["Can I give a new customer a discount?"]);
    const [again] = await testEmbedder.embed(["Can I give a new customer a discount?"]);
    expect(first).toHaveLength(DIMENSIONS);
    expect(Math.hypot(...first!)).toBeCloseTo(1, 10);
    expect(again).toEqual(first);
  });

  it("maps synonyms together, so a question in other words still matches", () => {
    expect(concepts("Can a client get a refund?")).toEqual(["customer", "get", "return"]);
    expect(concepts("PO number")).toEqual(["purchase-order", "number"]);
    expect(concepts("10% off")).toEqual(["percent", "discount"]);
  });

  it("scores related texts well above unrelated ones", async () => {
    const [question, related, unrelated] = await testEmbedder.embed([
      "How much discount can I give a client without asking my manager?",
      "1. A salesperson may give any customer a discount of up to 10% on an order without approval.",
      "4. Refunds go back to the original payment method within 5 working days of receiving the item.",
    ]);
    expect(cosineSimilarity(question!, related!)).toBeGreaterThan(0.3);
    expect(cosineSimilarity(question!, unrelated!)).toBeLessThan(0.1);
  });

  it("gives a text with no known words a direction (no all-zero vector)", async () => {
    const [vector] = await testEmbedder.embed(["the and of"]);
    expect(vector!.some((value) => value !== 0)).toBe(true);
  });
});

describe("toSql", () => {
  it("writes pgvector's text form", () => {
    expect(toSql([0.5, -1, 2])).toBe("[0.5,-1,2]");
  });
});

describe("splitPolicy: one passage per numbered rule, with its line", () => {
  it("cites the line each rule starts on, counting the title and blank lines", () => {
    const { title, passages } = splitPolicy(
      ["# Discount policy", "Owner: sales.", "", "1. First rule.", "2. Second rule,", "   wrapped onto a second line.", "", "3. Third."].join("\n"),
    );
    expect(title).toBe("Discount policy");
    expect(passages).toEqual([
      { line: 4, content: "1. First rule." },
      { line: 5, content: "2. Second rule, wrapped onto a second line." },
      { line: 8, content: "3. Third." },
    ]);
  });

  it("handles Windows line endings the same way", () => {
    expect(splitPolicy("# T\r\n\r\n1. A.\r\n2. B.\r\n").passages).toEqual([
      { line: 3, content: "1. A." },
      { line: 4, content: "2. B." },
    ]);
  });

  it("refuses a document without a title, without rules, with too many rules or too long a rule", () => {
    expect(() => splitPolicy("1. A rule.")).toThrow(PolicyFormatError);
    expect(() => splitPolicy("# Title\nJust some text.")).toThrow(/no numbered rules/);
    const many = ["# T", ...Array.from({ length: MAX_RULES + 1 }, (_, index) => `${index + 1}. Rule.`)].join("\n");
    expect(() => splitPolicy(many)).toThrow(/limit is 60/);
    expect(() => splitPolicy(`# T\n1. ${"x".repeat(2001)}`)).toThrow(/on line 2 is 2004 characters/);
  });
});

describe("the two companies' policies", () => {
  const SETS = ["harbor", "summit"];
  const DOCUMENTS = ["credit-terms", "discounts", "returns"];

  it("has the same three documents for each company, each splitting into numbered rules", () => {
    for (const set of SETS) {
      const found = Object.keys(POLICY_FILES)
        .filter((path) => path.startsWith(`../policies/${set}/`))
        .map((path) => path.split("/").pop()!.replace(".md", ""))
        .sort();
      expect(found).toEqual(DOCUMENTS);
      for (const document of DOCUMENTS) {
        const { passages } = splitPolicy(policy(set, document));
        expect(passages.length, `${set}/${document}`).toBeGreaterThanOrEqual(6);
        // The first rule is on line 4: title, one "Applies to" line, a blank line.
        expect(passages[0]!.line, `${set}/${document}`).toBe(4);
        passages.forEach((passage, index) => expect(passage.content).toMatch(new RegExp(`^${index + 1}\\. `)));
      }
    }
  });

  it("gives the two companies different discount limits, so each must get its own rule", () => {
    const harbor = splitPolicy(policy("harbor", "discounts")).passages[0]!;
    const summit = splitPolicy(policy("summit", "discounts")).passages[0]!;
    expect(harbor).toEqual({ line: 4, content: expect.stringContaining("up to 10%") });
    expect(summit).toEqual({ line: 4, content: expect.stringContaining("up to 5%") });
  });
});
