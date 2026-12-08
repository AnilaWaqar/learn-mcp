import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_DOCUMENT_LENGTH } from "../../src/search-tools";
import type { ConnectedUser } from "../../test/auth";
import { readReply, sendConfirmed, toolCall, type JsonRpcResponse } from "../../test/mcp";
import { dedicatedOwner, owner } from "../../test/owner";
import { canRun, createCompanies, removeCompanies, type Companies } from "./fixture";

// add_policy_document: an admin adds or replaces one of their company's policy
// documents through the Worker (embedded with the AI binding; the tests use
// the offline test embedder). Alice's company is on the shared tier, Bob's on
// the dedicated tier, so a document must land in the right database.

let companies: Companies;
let nextId = 60000;

beforeAll(async () => {
  if (canRun) companies = await createCompanies();
}, 120_000);
afterAll(async () => {
  if (canRun) await removeCompanies(companies);
});

async function call(user: ConnectedUser, tool: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}
function text(reply: JsonRpcResponse): string {
  return (reply.result?.content as { text: string }[])[0]!.text;
}
async function add(user: ConnectedUser, document_id: string, body: string): Promise<JsonRpcResponse> {
  // A replacement is confirmed (step 16): this answers it the two-call way.
  return sendConfirmed((args) => call(user, "add_policy_document", args), { document_id, text: body });
}
async function passagesIn(sql: ReturnType<typeof owner>, orgId: string, documentId: string): Promise<{ line: number; content: string }[]> {
  return sql`
    SELECT line, content FROM public.policy_passages
    WHERE org_id = ${orgId} AND document_id = ${documentId} ORDER BY line`;
}
async function setRole(user: ConnectedUser, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3`)
    .bind(role, user.userId, user.orgId)
    .run();
}

const WARRANTY_V1 = [
  "# Warranty policy",
  "Applies to: all products.",
  "",
  "1. Every product carries a 12-month warranty against manufacturing faults.",
  "2. Warranty claims need the original invoice number.",
  "3. Damage from misuse or accidents isn't covered by the warranty.",
].join("\n");

const WARRANTY_V2 = [
  "# Warranty policy",
  "",
  "1. Every product carries a 24-month warranty against manufacturing faults.",
  "2. Warranty claims can be made online with a photo of the fault.",
].join("\n");

describe.skipIf(!canRun)("add_policy_document", () => {
  it("lets an admin add a document, one passage per rule, searchable at once with its citation", async () => {
    const reply = await add(companies.alice, "warranty", WARRANTY_V1);
    expect(reply.result?.isError).toBeUndefined();
    expect(reply.result?.structuredContent).toEqual({ document_id: "warranty", title: "Warranty policy", passages: 3, replaced: false });
    expect(text(reply)).toContain("Added \"Warranty policy\"");
    expect(await passagesIn(owner(), companies.alice.orgId, "warranty")).toEqual([
      { line: 4, content: "1. Every product carries a 12-month warranty against manufacturing faults." },
      { line: 5, content: "2. Warranty claims need the original invoice number." },
      { line: 6, content: "3. Damage from misuse or accidents isn't covered by the warranty." },
    ]);

    const search = await call(companies.alice, "search_sales_policy", { question: "How long is the warranty on a product?" });
    expect(search.result?.structuredContent).toMatchObject({
      abstained: false,
      passages: expect.arrayContaining([expect.objectContaining({ document_title: "Warranty policy", line: 4 })]),
    });
  });

  it("keeps the new document to that company: the other company can't find it", async () => {
    const search = await call(companies.bob, "search_sales_policy", { question: "How long is the warranty on a product?" });
    expect(JSON.stringify(search.result)).not.toContain("Warranty policy");
    expect(JSON.stringify(search.result)).not.toContain("12-month");
  });

  it("replaces the whole previous version in one go, and says so", async () => {
    const reply = await add(companies.alice, "warranty", WARRANTY_V2);
    expect(reply.result?.structuredContent).toEqual({ document_id: "warranty", title: "Warranty policy", passages: 2, replaced: true });
    expect(text(reply)).toContain("The previous version's rules are no longer searchable.");
    // The old rules are gone: no 12-month warranty, no third rule, new line numbers.
    expect(await passagesIn(owner(), companies.alice.orgId, "warranty")).toEqual([
      { line: 3, content: "1. Every product carries a 24-month warranty against manufacturing faults." },
      { line: 4, content: "2. Warranty claims can be made online with a photo of the fault." },
    ]);
    const search = await call(companies.alice, "search_sales_policy", { question: "How long is the warranty on a product?" });
    expect(JSON.stringify(search.result)).toContain("24-month");
    expect(JSON.stringify(search.result)).not.toContain("12-month");
  });

  it("gives the same result when the same document is sent twice (it's idempotent)", async () => {
    const before = await passagesIn(owner(), companies.alice.orgId, "warranty");
    const reply = await add(companies.alice, "warranty", WARRANTY_V2);
    expect(reply.result?.structuredContent).toMatchObject({ passages: 2, replaced: true });
    expect(await passagesIn(owner(), companies.alice.orgId, "warranty")).toEqual(before);
  });

  it("leaves the company's other documents alone", async () => {
    const discounts = await passagesIn(owner(), companies.alice.orgId, "discounts");
    expect(discounts.length).toBe(7);
  });

  it("stores a dedicated-tier company's document in its own database, never the shared one", async () => {
    const reply = await add(companies.bob, "warranty", WARRANTY_V1);
    expect(reply.result?.structuredContent).toMatchObject({ passages: 3, replaced: false });
    expect(await passagesIn(dedicatedOwner(), companies.bob.orgId, "warranty")).toHaveLength(3);
    expect(await passagesIn(owner(), companies.bob.orgId, "warranty")).toEqual([]);
  });

  it("refuses a member with a clear 403, checked on every request, and writes nothing", async () => {
    await setRole(companies.alice, "member");
    try {
      const reply = await add(companies.alice, "sneaky", WARRANTY_V1);
      expect(reply.result?.isError).toBe(true);
      expect(text(reply)).toContain("Forbidden (403): only company admins can add or replace policy documents");
    } finally {
      await setRole(companies.alice, "admin");
    }
    expect(await passagesIn(owner(), companies.alice.orgId, "sneaky")).toEqual([]);
  });

  it("explains a badly formatted document, and saves nothing", async () => {
    const noRules = await add(companies.alice, "notes", "# Notes\nJust some thoughts about returns.");
    expect(reply(noRules)).toMatch(/wasn't saved: The document has no numbered rules/);
    const noTitle = await add(companies.alice, "notes", "1. A rule with no title above it.");
    expect(reply(noTitle)).toMatch(/wasn't saved: The document needs a title/);
    expect(await passagesIn(owner(), companies.alice.orgId, "notes")).toEqual([]);

    function reply(response: JsonRpcResponse): string {
      expect(response.result?.isError).toBe(true);
      return text(response);
    }
  });

  it("refuses a document that's too large, or a bad document_id, before doing anything", async () => {
    const huge = `# Big\n${"1. A rule. ".repeat(MAX_DOCUMENT_LENGTH / 10)}`;
    expect(JSON.stringify(await add(companies.alice, "big", huge))).toMatch(/at most 20,000 characters/);
    expect(JSON.stringify(await add(companies.alice, "Returns!", WARRANTY_V1))).toMatch(/short lowercase name/);
    expect(await passagesIn(owner(), companies.alice.orgId, "big")).toEqual([]);
  });
});
