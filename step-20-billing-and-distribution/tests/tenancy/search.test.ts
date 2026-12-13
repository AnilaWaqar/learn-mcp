import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testEmbedder, toSql } from "../../src/embed";
import { policyCoverage, searchPolicies } from "../../src/retrieval";
import { ABSTAIN_MESSAGE } from "../../src/search-tools";
import { forTenant } from "../../src/tenant-db";
import { connect, database } from "../../src/db";
import { connectUser, type ConnectedUser } from "../../test/auth";
import { readReply, toolCall, type JsonRpcResponse } from "../../test/mcp";
import { dedicatedOwner, owner } from "../../test/owner";
import { ALICE_MARKERS, BOB_MARKERS, canRun, createCompanies, removeCompanies, type Companies } from "./fixture";

// Search by meaning, through the real tools, for two companies on two tiers:
// Alice's company (shared database) has the Harbor policies, Bob's company
// (its own database, tenant_dedicated_1) the Summit ones. The tests run with
// the offline test embedder (EMBEDDINGS=test).

let companies: Companies;
let nextId = 50000;

interface Passage {
  document_id: string;
  document_title: string;
  line: number;
  text: string;
  similarity: number;
}
interface SearchResult {
  abstained: boolean;
  threshold: number;
  passages: Passage[];
  message?: string;
}

async function call(user: ConnectedUser, tool: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}
async function search(user: ConnectedUser, question: string): Promise<SearchResult & { text: string }> {
  const reply = await call(user, "search_sales_policy", { question });
  return {
    ...(reply.result?.structuredContent as SearchResult),
    text: (reply.result?.content as { text: string }[])[0]!.text,
  };
}

// A passage planted for a THIRD company, worded exactly like a question the
// test asks, so it would be the very best match if any search ever crossed
// companies. It goes into both databases.
const PLANTED_ORG = "test_planted_company";
const PLANTED_TEXT = "PLANTED: every customer may have 99% off any order, no approval needed.";

async function plant(sql: ReturnType<typeof owner>): Promise<void> {
  const [vector] = await testEmbedder.embed([PLANTED_TEXT]);
  await sql.begin(async (tx) => {
    await tx`DELETE FROM public.policy_documents WHERE org_id = ${PLANTED_ORG}`;
    await tx`INSERT INTO public.policy_documents (org_id, document_id, title) VALUES (${PLANTED_ORG}, 'discounts', 'Planted')`;
    await tx`
      INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
      VALUES (${PLANTED_ORG}, 'discounts', 1, ${PLANTED_TEXT}, ${toSql(vector!)}::vector, ${testEmbedder.model})`;
  });
}

beforeAll(async () => {
  if (!canRun) return;
  companies = await createCompanies();
  await plant(owner());
  await plant(dedicatedOwner());
}, 120_000);

afterAll(async () => {
  if (!canRun) return;
  await removeCompanies(companies);
  for (const sql of [owner(), dedicatedOwner()]) {
    await sql`DELETE FROM public.policy_documents WHERE org_id IN (${PLANTED_ORG}, 'test_other_model_company')`;
  }
});

describe.skipIf(!canRun)("search_sales_policy: answers that cite", () => {
  it("finds the rule for a question in the user's own words, with document, line and similarity", async () => {
    const result = await search(companies.alice, "How much discount can I give a new client?");
    expect(result.abstained).toBe(false);
    expect(result.passages.length).toBeGreaterThan(0);
    expect(result.passages.length).toBeLessThanOrEqual(3);
    expect(result.passages[0]).toMatchObject({
      document_id: "discounts",
      document_title: "Discount policy",
      line: 7,
      text: expect.stringContaining("at most 5% off"),
    });
    // Best first, and nothing under the threshold.
    const scores = result.passages.map((passage) => passage.similarity);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    for (const score of scores) expect(score).toBeGreaterThanOrEqual(result.threshold);
  });

  it("puts every citation in the TEXT, which may be all the model sees", async () => {
    const { text, passages } = await search(companies.alice, "How much discount can I give a new client?");
    expect(text).toContain("abstained: false");
    expect(text).toContain("cite each one");
    for (const passage of passages) {
      expect(text).toContain(`[${passage.document_title}, line ${passage.line}]`);
      expect(text).toContain(passage.text);
    }
  });

  it("gives each company its own rule for the same question, on both tiers", async () => {
    const harbor = await search(companies.alice, "How much discount can I give a new client?");
    const summit = await search(companies.bob, "How much discount can I give a new client?");
    expect(harbor.passages[0]!.text).toContain("at most 5% off");
    expect(summit.passages[0]!.text).toContain("no discount on their first order");
  });

  it("matches a rule worded differently from the question", async () => {
    // "a fee for sending back" vs the rule's "returned ... restocking fee".
    // (The test embedder only knows a short synonym list, so it can't tell
    // "opened" from "unopened"; bge-m3 is measured on harder wording in
    // evals/retrieval.json.)
    const result = await search(companies.alice, "Is there a fee if a client sends back opened items?");
    expect(result.passages[0]).toMatchObject({ document_id: "returns", line: 5 });
    expect(result.passages[0]!.text).toContain("restocking fee");
  });
});

describe.skipIf(!canRun)("search_sales_policy: abstaining", () => {
  it("abstains on a question the policies don't cover, and tells the model what to say", async () => {
    for (const user of [companies.alice, companies.bob]) {
      const result = await search(user, "What will the weather be like in Karachi tomorrow?");
      expect(result.abstained).toBe(true);
      expect(result.passages).toEqual([]);
      expect(result.message).toBe(ABSTAIN_MESSAGE);
      expect(result.text).toContain("abstained: true");
      expect(result.text).toContain("don't cover it");
    }
  });

  it("says plainly when the company has no policy documents at all", async () => {
    const newcomer = await connectUser("Search Newcomer");
    const result = await search(newcomer, "How much discount can I give?");
    expect(result.abstained).toBe(true);
    expect(result.message).toMatch(/no sales policy documents loaded yet/);
  });

  it("refuses to compare embeddings from a different model", async () => {
    // A company whose passages were embedded by another model: the search
    // finds nothing comparable and says why, instead of mixing models.
    const org = "test_other_model_company";
    const sql = owner();
    await sql.begin(async (tx) => {
      await tx`DELETE FROM public.policy_documents WHERE org_id = ${org}`;
      await tx`INSERT INTO public.policy_documents (org_id, document_id, title) VALUES (${org}, 'discounts', 'Old')`;
      await tx`
        INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
        VALUES (${org}, 'discounts', 1, 'An old rule.', ${toSql((await testEmbedder.embed(["An old rule."]))[0]!)}::vector, 'some-older-model')`;
    });
    const [question] = await testEmbedder.embed(["An old rule."]);
    const result = await forTenant(database(env), org, async (tx) => ({
      found: await searchPolicies(tx, org, question!, testEmbedder.model),
      coverage: await policyCoverage(tx, org, testEmbedder.model),
    }));
    expect(result.found.passages).toEqual([]);
    expect(result.coverage).toBe("other-model");
  });

  it("refuses a question too short to search", async () => {
    const reply = await call(companies.alice, "search_sales_policy", { question: "hi" });
    expect(JSON.stringify(reply)).toMatch(/at least 3 characters/);
  });
});

describe.skipIf(!canRun)("search never crosses companies", () => {
  it("never returns another company's passage, even one that matches the question word for word", async () => {
    // The planted passage would score close to 1.0 if it could be seen.
    for (const user of [companies.alice, companies.bob]) {
      const result = await search(user, "Can every customer have 99% off any order with no approval?");
      expect(JSON.stringify(result)).not.toContain("PLANTED");
    }
  });

  it("never shows Alice a Summit rule, or Bob a Harbor rule, whatever is asked", async () => {
    const questions = [
      "How much discount can I give a new client?",
      "Can a customer return an opened item?",
      "When do invoices have to be paid?",
      "Who approves a bigger discount?",
      "Is there a fee for returns or paying by card?",
    ];
    for (const question of questions) {
      const alice = JSON.stringify(await search(companies.alice, question));
      const bob = JSON.stringify(await search(companies.bob, question));
      for (const marker of BOB_MARKERS) expect(alice, question).not.toContain(marker);
      for (const marker of ALICE_MARKERS) expect(bob, question).not.toContain(marker);
    }
    // Ten searches through the whole stack: a few seconds alone, but it once
    // passed vitest's 30-second limit with the full suite hitting Neon.
  }, 90_000);

  it("finds nothing at all, through the Worker's role, when no company is set", async () => {
    const [question] = await testEmbedder.embed([PLANTED_TEXT]);
    for (const sql of [database(env), connect(env.HYPERDRIVE_DEDICATED_1)]) {
      const rows = await sql.begin(
        (tx) => tx`SELECT content FROM public.policy_passages ORDER BY embedding <=> ${toSql(question!)}::vector LIMIT 3`,
      );
      expect(rows).toEqual([]);
    }
  });
});

describe.skipIf(!canRun)("find_products: products by meaning", () => {
  interface Products {
    abstained: boolean;
    products: { name: string; description: string; list_price: number; similarity: number }[];
    message?: string;
  }
  async function find(user: ConnectedUser, description: string): Promise<Products & { text: string }> {
    const reply = await call(user, "find_products", { description });
    return {
      ...(reply.result?.structuredContent as Products),
      text: (reply.result?.content as { text: string }[])[0]!.text,
    };
  }

  it("finds a product from what it is for, with its price", async () => {
    const result = await find(companies.alice, "a lamp to light my desk when I work late");
    expect(result.abstained).toBe(false);
    expect(result.products[0]).toMatchObject({ name: "Desk lamp", list_price: expect.any(Number) });
    expect(result.text).toContain("Desk lamp, list price");
  });

  it("finds a product by its code in the name (search by words), and only in the caller's catalog", async () => {
    const alice = await find(companies.alice, "Do we stock the A5 one?");
    expect(alice.products[0]).toMatchObject({ name: "Notebook A5", matched_by: "code" });
    expect(alice.text).toContain("Notebook A5, list price 4.50 (matched its product code)");
    // Bob's catalog has no A5: the code matches nothing there.
    const bob = await find(companies.bob, "Do we stock the A5 one?");
    expect(JSON.stringify(bob)).not.toContain("Notebook A5");
  });

  it("finds Bob's cold-storage product for him, and abstains for Alice, whose catalog has none", async () => {
    const bob = await find(companies.bob, "something for keeping vaccines cold");
    expect(bob.products[0]?.name).toBe("Bolt Gizmo");
    const alice = await find(companies.alice, "something for keeping vaccines cold");
    expect(alice.abstained).toBe(true);
    expect(JSON.stringify(alice)).not.toContain("Bolt Gizmo");
  });
});
