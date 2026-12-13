// Skills over MCP (io.modelcontextprotocol/skills, Beta; book lessons 20.11
// and 20.12): the server serves packaged know-how next to its tools. A client
// first sees only each skill's name and description (skills/list), and reads
// the files (resources/read on skill:// URIs) only when the skill is needed.
//
// The SDK's SkillsExtension does the protocol work: it declares the extension
// in server/discover, answers skills/list and skills/get, and serves the
// skill:// files. This module only says WHICH skills this caller gets.
//
// Each entry publishes a sha256 digest and the size of every file, computed by
// skillEntry from the exact bytes we serve. The client checks them before using
// a file, and its approval is bound to them, so changing a skill's text changes
// its digest and the client asks the user to approve it again.
//
// The skill files are bundled into the Worker as text (the "rules" entry for
// **/*.md in wrangler.jsonc). Workers have no file system at run time.
import type { McpServer } from "@modelcontextprotocol/server";
import { SkillsExtension, skillEntry, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { safeErrorFields } from "./errors";
import monthlySalesReviewSkill from "./skills/monthly-sales-review/SKILL.md";
import respondingToEventsSkill from "./skills/responding-to-events/SKILL.md";
import salesDashboardSkill from "./skills/sales-dashboard/SKILL.md";
import salesPolicyAnswersSkill from "./skills/sales-policy-answers/SKILL.md";

// Shared skills: the same for every company, so they must never hold any
// company's data. Each skill's files are keyed by their path in the skill's
// folder. The folder name is the skill's name, and the spec requires the two
// to match.
const SHARED_SKILLS: Record<string, Record<string, string>> = {
  "monthly-sales-review": { "SKILL.md": monthlySalesReviewSkill },
  "sales-policy-answers": { "SKILL.md": salesPolicyAnswersSkill },
  // Step 15: what to do when an event arrives.
  "responding-to-events": { "SKILL.md": respondingToEventsSkill },
  // Step 19: which screen (tool and panels) for which question.
  "sales-dashboard": { "SKILL.md": salesDashboardSkill },
};

const SKILL_BASE_URI = "skill://";

interface ServedSkill {
  entry: Skill;
  // Every file of the skill, by its full skill:// URI.
  files: Map<string, string>;
}

async function serve(skillPath: string, files: Record<string, string>): Promise<ServedSkill> {
  const entry = await skillEntry(skillPath, files, { baseUri: SKILL_BASE_URI });
  const byUri = new Map(Object.entries(files).map(([path, text]) => [`${SKILL_BASE_URI}${skillPath}/${path}`, text]));
  return { entry, files: byUri };
}

function mimeTypeFor(uri: string): string {
  return uri.endsWith(".md") ? "text/markdown" : "text/plain";
}

// Builds the caller's company-playbook SKILL.md. Every company gets one, even
// before an admin has set a playbook (then it says so), because clients such
// as Claude keep their own copy of a connector's skill list and don't refresh
// it often: a skill that only appeared later wasn't seen (step 10, prompt 7).
// Listed from the first connection, only its content and digest change later,
// and a changed digest is what makes the client ask for approval again.
// server.ts passes one bound to the verified tenant, so this module never
// sees, and never takes, a company ID.
export type PlaybookSkillLoader = () => Promise<string>;

// Called by createServer for each request. The skills are built on the first
// skills request and then reused for the rest of this request only: nothing
// is kept between requests.
export function registerSkills(server: McpServer, loadPlaybookSkill: PlaybookSkillLoader): void {
  let built: Promise<ServedSkill[]> | undefined;
  const skills = () =>
    (built ??= (async () => {
      const shared = await Promise.all(Object.entries(SHARED_SKILLS).map(([skillPath, files]) => serve(skillPath, files)));
      // The per-company skill: one URI (skill://company-playbook/SKILL.md)
      // for every company, but its content is built from the caller's own
      // row, so reading it can only ever give the caller's playbook.
      try {
        return [...shared, await serve("company-playbook", { "SKILL.md": await loadPlaybookSkill() })];
      } catch (error) {
        // The database or the cache failed. A skills list may be partial
        // (spec), so the shared skills are still served rather than nothing;
        // only the playbook is missing until the next request.
        console.error("company-playbook skill unavailable", safeErrorFields(error));
        return shared;
      }
    })());

  const source: SkillSource = {
    async list() {
      return { skills: (await skills()).map((skill) => skill.entry) };
    },
    // Undefined for a URI we don't serve: the SDK answers -32602, "No skill
    // is served at ...", without saying whether it exists for someone else.
    async get(uri) {
      return (await skills()).find((skill) => skill.entry.uri === uri)?.entry;
    },
    async read(uri) {
      for (const skill of await skills()) {
        const text = skill.files.get(uri);
        if (text !== undefined) return { text, mimeType: mimeTypeFor(uri) };
      }
      return undefined;
    },
  };

  new SkillsExtension({
    source,
    // private, never public: the list and the playbook depend on the caller's
    // company, so no shared cache may hand one company's answer to another.
    // ttlMs 0: the client asks again each time instead of reusing an old list.
    cacheHint: { ttlMs: 0, cacheScope: "private" },
    // A broken skill (bad frontmatter, a name that doesn't match its folder)
    // fails loudly instead of being served with only a warning in the logs.
    strict: true,
  }).attach(server);
}
