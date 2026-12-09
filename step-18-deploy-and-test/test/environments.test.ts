import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { RESOURCE_PREFIXES, RESOURCES, resourceNames } from "../src/resource-names";
import configText from "../wrangler.jsonc?raw";

// The three environments in wrangler.jsonc (step 18, DEPLOYMENT.md). Wrangler
// copies no binding into an environment, so each lists its own, and a copied
// ID or a forgotten queue would only show up after a deploy: staging writing
// to production's data, or messages nobody reads. These tests read the config
// file itself, so that mistake fails here first. They run offline.

interface Consumer {
  queue: string;
  dead_letter_queue?: string;
  [setting: string]: unknown;
}
interface Environment {
  name: string;
  d1_databases: { binding: string; database_name: string; database_id: string }[];
  hyperdrive: { binding: string; id: string }[];
  kv_namespaces: { binding: string; id: string }[];
  ai: { binding: string };
  durable_objects: { bindings: { name: string; class_name: string; script_name?: string }[] };
  queues: { producers: { queue: string; binding: string }[]; consumers: Consumer[] };
  workflows: { name: string; binding: string; class_name: string; script_name?: string }[];
  triggers: { crons: string[] };
  vars: Record<string, string>;
}

// JSON with // comments. A string is matched first and kept, so the "//" in a
// URL is never taken for a comment.
const config = JSON.parse(configText.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*/g, (_, text?: string) => text ?? "")) as Environment & {
  env: { staging: Environment; production: Environment };
};
const ENVIRONMENTS = { dev: config as Environment, staging: config.env.staging, production: config.env.production };
const names = Object.keys(ENVIRONMENTS) as (keyof typeof ENVIRONMENTS)[];

// Everything an environment holds data or messages in, by its ID or name.
function resourcesOf(e: Environment): string[] {
  return [
    e.name,
    ...e.d1_databases.flatMap((d) => [d.database_id, d.database_name]),
    ...e.hyperdrive.map((h) => h.id),
    ...e.kv_namespaces.map((k) => k.id),
    ...e.queues.consumers.map((c) => c.queue),
    ...e.workflows.map((w) => w.name),
  ];
}

// The same environment with its own names and IDs taken out: what's left
// (bindings, classes, queue settings) must be the same everywhere.
function shapeOf(e: Environment) {
  const suffix = (name: string) => name.slice(e.vars.RESOURCE_PREFIX!.length);
  return {
    d1: e.d1_databases.map((d) => d.binding),
    hyperdrive: e.hyperdrive.map((h) => h.binding),
    kv: e.kv_namespaces.map((k) => k.binding),
    ai: e.ai.binding,
    durableObjects: e.durable_objects.bindings,
    producers: e.queues.producers.map((p) => ({ ...p, queue: suffix(p.queue) })),
    consumers: e.queues.consumers.map((c) => ({ ...c, queue: suffix(c.queue), dead_letter_queue: c.dead_letter_queue && suffix(c.dead_letter_queue) })),
    workflows: e.workflows.map((w) => ({ ...w, name: suffix(w.name) })),
    vars: Object.keys(e.vars).sort(),
  };
}

describe("the environments in wrangler.jsonc", () => {
  it.each(names)("%s uses its own Worker name, queues and Workflow, the ones the code expects", (name) => {
    const e = ENVIRONMENTS[name];
    const prefix = RESOURCE_PREFIXES[name];
    expect(e.name).toBe(prefix);
    expect(e.vars.RESOURCE_PREFIX).toBe(prefix);

    const expected = resourceNames(prefix);
    const { reportWorkflow, ...queues } = expected;
    expect(e.workflows.map((w) => w.name)).toEqual([reportWorkflow]);
    expect(e.queues.consumers.map((c) => c.queue).sort()).toEqual(Object.values(queues).sort());
    expect(Object.fromEntries(e.queues.producers.map((p) => [p.binding, p.queue]))).toEqual({
      ORDER_IMPORTS: expected.importQueue,
      EVENTS: expected.eventsQueue,
      AUDIT: expected.auditQueue,
    });
    const deadLetters = Object.fromEntries(e.queues.consumers.filter((c) => c.dead_letter_queue).map((c) => [c.queue, c.dead_letter_queue]));
    expect(deadLetters).toEqual({
      [expected.importQueue]: expected.importDeadLetterQueue,
      [expected.eventsQueue]: expected.eventsDeadLetterQueue,
      [expected.auditQueue]: expected.auditDeadLetterQueue,
    });
  });

  it("staging and production share no database, cache, queue or Workflow", () => {
    const staging = resourcesOf(ENVIRONMENTS.staging);
    const production = resourcesOf(ENVIRONMENTS.production);
    expect(staging.filter((id) => production.includes(id))).toEqual([]);
    // Nor does one use the same database twice (shared and dedicated).
    for (const ids of [staging, production]) expect(new Set(ids).size).toBe(ids.length);
    // A script_name would point a binding at another Worker's objects or runs.
    for (const e of Object.values(ENVIRONMENTS)) {
      for (const binding of [...e.durable_objects.bindings, ...e.workflows]) expect(binding).not.toHaveProperty("script_name");
    }
  });

  it("dev, the default of a deploy without --env, points at no real database or cache", () => {
    const { d1_databases, hyperdrive, kv_namespaces } = ENVIRONMENTS.dev;
    expect([...d1_databases.map((d) => d.database_id), ...hyperdrive.map((h) => h.id), ...kv_namespaces.map((k) => k.id)]).toEqual(Array(4).fill("local-only"));
  });

  it("all three have the same bindings, classes and queue settings", () => {
    const dev = shapeOf(ENVIRONMENTS.dev);
    expect(shapeOf(ENVIRONMENTS.staging)).toEqual(dev);
    expect(shapeOf(ENVIRONMENTS.production)).toEqual(dev);
  });

  it("only production runs the hourly sweep", () => {
    expect(names.filter((name) => ENVIRONMENTS[name].triggers.crons.length > 0)).toEqual(["production"]);
  });

  it("holds no secret in any environment's vars", () => {
    for (const e of Object.values(ENVIRONMENTS)) expect(Object.keys(e.vars).sort()).toEqual(["EMBEDDINGS", "RESOURCE_PREFIX", "SSO_TRUSTED_ORIGINS"]);
  });
});

describe("resourceNames", () => {
  it("uses the running environment's prefix", () => {
    expect(env.RESOURCE_PREFIX).toBe(RESOURCE_PREFIXES.dev);
    expect(RESOURCES).toEqual(resourceNames(RESOURCE_PREFIXES.dev));
  });

  it.each(["", "learn-mcp-step-17", "learn-mcp-step-18-stagin", "learn-mcp-step-18-"])("refuses the prefix %j", (prefix) => {
    expect(() => resourceNames(prefix)).toThrow(/RESOURCE_PREFIX/);
  });
});
