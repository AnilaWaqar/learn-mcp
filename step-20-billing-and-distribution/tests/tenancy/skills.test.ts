import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConnectedUser } from "../../test/auth";
import { bearer, mcpRequest, readReply, type JsonRpcResponse } from "../../test/mcp";
import { ALICE_MARKERS, BOB_MARKERS, canRun, createCompanies, removeCompanies, type Companies } from "./fixture";

// Skills over MCP (step 10), across companies. Both companies get the same
// shared skill, and each gets its own company-playbook skill at the SAME URI,
// built from its own row: Alice's (shared tier) from the shared database,
// Bob's (dedicated tier) from his own. Through skills/list, skills/get and
// resources/read, neither may ever see the other's playbook, and every answer
// must be private, so no shared cache can pass one company's skill to the other.

const PLAYBOOK_URI = "skill://company-playbook/SKILL.md";
const ALICE_PLAYBOOK = "Harbor net-45";
const BOB_PLAYBOOK = "Summit pallet-rate";

let companies: Companies;
beforeAll(async () => {
  if (canRun) companies = await createCompanies();
}, 120_000);
afterAll(async () => {
  if (canRun) await removeCompanies(companies);
});

let nextId = 26000;
async function rpc(user: ConnectedUser, method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  const headers = { ...bearer(user.token), ...(method === "resources/read" ? { "Mcp-Name": String(params.uri) } : {}) };
  return readReply(await exports.default.fetch(mcpRequest(nextId++, method, params, headers)));
}

describe.skipIf(!canRun)("skills across companies", () => {
  it("lists the shared skill and a playbook for both companies", async () => {
    for (const user of [companies.alice, companies.bob]) {
      const skills = (await rpc(user, "skills/list")).result?.skills as { uri: string }[];
      expect(skills.map((skill) => skill.uri).sort()).toEqual([
        PLAYBOOK_URI,
        "skill://monthly-sales-review/SKILL.md",
        "skill://responding-to-events/SKILL.md",
        "skill://sales-dashboard/SKILL.md",
        "skill://sales-policy-answers/SKILL.md",
      ]);
    }
  });

  it("serves each company its own playbook, at the same URI", async () => {
    const read = async (user: ConnectedUser) =>
      ((await rpc(user, "resources/read", { uri: PLAYBOOK_URI })).result?.contents as { text: string }[])[0]!.text;
    expect(await read(companies.alice)).toContain(ALICE_PLAYBOOK);
    expect(await read(companies.bob)).toContain(BOB_PLAYBOOK);
  });

  it("never shows one company the other's playbook through skills/list, skills/get or resources/read", async () => {
    const leaks: string[] = [];
    for (const [me, otherMarkers] of [
      [companies.alice, [...BOB_MARKERS, BOB_PLAYBOOK]],
      [companies.bob, [...ALICE_MARKERS, ALICE_PLAYBOOK]],
    ] as const) {
      // A guessed URI with the other company in it is refused, not served.
      const guessed = `skill://${otherMarkers[0]}/company-playbook/SKILL.md`;
      const replies = {
        "skills/list": await rpc(me, "skills/list"),
        "skills/get": await rpc(me, "skills/get", { uri: PLAYBOOK_URI }),
        "resources/read": await rpc(me, "resources/read", { uri: PLAYBOOK_URI }),
        "guessed skills/get": await rpc(me, "skills/get", { uri: guessed }),
      };
      for (const [method, reply] of Object.entries(replies)) {
        // The refusal repeats the URI the caller sent ("No skill is served at
        // ..."): that's their own input, not the other company's data.
        const body = JSON.stringify(reply).replaceAll(guessed, "<sent uri>");
        for (const marker of otherMarkers) if (body.includes(marker)) leaks.push(`${method} showed "${marker}"`);
      }
      expect(replies["guessed skills/get"].error?.code).toBe(-32602);
    }
    expect(leaks).toEqual([]);
  });

  it("publishes a different digest for each company's playbook", async () => {
    const digest = async (user: ConnectedUser) => {
      const skill = (await rpc(user, "skills/get", { uri: PLAYBOOK_URI })).result?.skill as { resources: { digest: string }[] };
      return skill.resources[0]!.digest;
    };
    expect(await digest(companies.alice)).not.toBe(await digest(companies.bob));
  });

  it("marks every skills answer private, never public", async () => {
    for (const user of [companies.alice, companies.bob]) {
      for (const [method, params] of [
        ["skills/list", {}],
        ["skills/get", { uri: PLAYBOOK_URI }],
        ["resources/read", { uri: PLAYBOOK_URI }],
      ] as const) {
        expect((await rpc(user, method, params)).result, `${method}`).toMatchObject({ cacheScope: "private" });
      }
    }
  });
});
