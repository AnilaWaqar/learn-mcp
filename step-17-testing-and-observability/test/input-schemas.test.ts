import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectUser, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply } from "./mcp";

// Step 16, prompt 5: every tool's published input schema is tight. Walks
// tools/list and checks every field the model can send has limits: strings a
// maximum length (or an enum, a pattern or a format), numbers a minimum and a
// maximum, arrays a maximum number of items, and objects no extra keys.

type Schema = Record<string, unknown> & {
  type?: string | string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  anyOf?: Schema[];
  oneOf?: Schema[];
};

function problems(path: string, schema: Schema, out: string[]): void {
  for (const branch of [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) problems(path, branch, out);
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.includes("string") && schema.enum === undefined && schema.const === undefined) {
    if (typeof schema.maxLength !== "number") out.push(`${path}: string without maxLength`);
  }
  if (types.includes("number") || types.includes("integer")) {
    if (schema.enum === undefined && schema.const === undefined) {
      if (typeof schema.minimum !== "number" && typeof schema.exclusiveMinimum !== "number") out.push(`${path}: number without minimum`);
      if (typeof schema.maximum !== "number" && typeof schema.exclusiveMaximum !== "number") out.push(`${path}: number without maximum`);
    }
  }
  if (types.includes("array")) {
    if (typeof schema.maxItems !== "number") out.push(`${path}: array without maxItems`);
    if (schema.items) problems(`${path}[]`, schema.items, out);
  }
  if (types.includes("object")) {
    if (schema.additionalProperties !== false) out.push(`${path}: object allows extra keys`);
    for (const [key, value] of Object.entries(schema.properties ?? {})) problems(`${path}.${key}`, value, out);
  }
}

let user: ConnectedUser;
beforeAll(async () => {
  user = await connectUser("Schema Checker");
});

describe("every tool's input schema", () => {
  it("limits every string, number, array and object the model can send", async () => {
    const reply = await readReply(await exports.default.fetch(mcpRequest(16_500, "tools/list", {}, bearer(user.token))));
    const tools = reply.result?.tools as { name: string; inputSchema: Schema }[];
    const found: string[] = [];
    for (const tool of tools) problems(tool.name, tool.inputSchema, found);
    expect(found).toEqual([]);
  });
});
