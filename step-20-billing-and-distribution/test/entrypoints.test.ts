import { createExecutionContext, createMessageBatch, createScheduledController, getQueueResult, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AUDIT_DEAD_LETTER_QUEUE, AUDIT_QUEUE } from "../src/audit";
import { EVENTS_DEAD_LETTER_QUEUE, EVENTS_QUEUE } from "../src/event-delivery";
import { DEAD_LETTER_QUEUE, IMPORT_QUEUE } from "../src/imports";
import worker from "../src/index";
import { connectUser } from "./auth";

// The Worker's two background entry points (step 17, prompt 3). Cloudflare
// calls queue() with batches from six queues and scheduled() from the hourly
// cron. The consumers and the sweep have their own tests; these check the
// wiring in src/index.ts: each queue name reaches its own consumer and only
// that one, and the cron runs the sweep to the end. They run offline: a
// message of the wrong shape is dropped by its consumer before any database.

// Everything the Worker logs during one call, as "level message" lines.
function captureLogs(): string[] {
  const lines: string[] = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(`${level} ${String(args[0])}`);
    });
  }
  return lines;
}

afterEach(() => {
  vi.restoreAllMocks();
});

// One batch of one message to the Worker's queue() handler, the way
// Cloudflare delivers it; returns what was acked and what was logged.
async function deliver(queue: string, body: unknown) {
  const logs = captureLogs();
  const batch = createMessageBatch(queue, [{ id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body }]);
  const ctx = createExecutionContext();
  await worker.queue(batch as MessageBatch<unknown>, env);
  const result = await getQueueResult(batch, ctx);
  vi.restoreAllMocks();
  return { id: batch.messages[0]!.id, result, logs };
}

// What each consumer logs when it drops a message of the wrong shape. The
// events dead-letter consumer drops one without a word, so it has none.
const CONSUMER_SIGNS = {
  imports: "error import: bad message, dropped",
  importsDlq: "error import dlq: bad message, dropped",
  events: "error events: bad message, dropped",
  audit: "error audit: bad message, dropped",
  auditDlq: "error audit dlq: records not written to the audit log",
  unknown: "error queue: message from an unknown queue, dropped",
} as const;
type Consumer = keyof typeof CONSUMER_SIGNS | "eventsDlq";

const ROUTES: [queue: string, consumer: Consumer][] = [
  [IMPORT_QUEUE, "imports"],
  [DEAD_LETTER_QUEUE, "importsDlq"],
  [EVENTS_QUEUE, "events"],
  [EVENTS_DEAD_LETTER_QUEUE, "eventsDlq"],
  [AUDIT_QUEUE, "audit"],
  [AUDIT_DEAD_LETTER_QUEUE, "auditDlq"],
];

describe("queue(): each queue reaches its own consumer", () => {
  it("names the six queues of the environment it runs in (dev)", () => {
    expect(ROUTES.map(([queue]) => queue)).toEqual([
      "learn-mcp-step-20-dev-order-imports",
      "learn-mcp-step-20-dev-order-imports-dlq",
      "learn-mcp-step-20-dev-events",
      "learn-mcp-step-20-dev-events-dlq",
      "learn-mcp-step-20-dev-audit",
      "learn-mcp-step-20-dev-audit-dlq",
    ]);
  });

  it.each(ROUTES)("%s goes to the %s consumer and no other", async (queue, consumer) => {
    const { id, result, logs } = await deliver(queue, { not: "a real message" });
    // Dropped (acked), never retried: retrying can't fix a message's shape.
    expect(result.explicitAcks).toEqual([id]);
    expect(result.retryMessages).toEqual([]);
    for (const [name, sign] of Object.entries(CONSUMER_SIGNS)) {
      if (name === consumer) expect(logs, `${queue} should reach ${name}`).toContain(sign);
      else expect(logs, `${queue} must not reach ${name}`).not.toContain(sign);
    }
  });

  it("drops a message from a queue it doesn't know, without treating it as an import", async () => {
    // Step 19's (and 18's) queue names: if a binding were ever left pointing at one, its
    // messages must never write orders in step 20. The same goes for another
    // environment's queues: production's messages never reach dev's data.
    for (const queue of [
      "learn-mcp-step-19-order-imports",
      "learn-mcp-step-18-order-imports",
      "learn-mcp-step-20-order-imports",
      "something-else",
    ]) {
      const { id, result, logs } = await deliver(queue, { envelope: {}, importId: "x", rows: [] });
      expect(result.explicitAcks).toEqual([id]);
      expect(logs).toContain(CONSUMER_SIGNS.unknown);
      expect(logs).not.toContain(CONSUMER_SIGNS.imports);
    }
  });

  it("acks or retries each message itself and never throws, even for a mixed batch", async () => {
    const batch = createMessageBatch(
      EVENTS_QUEUE,
      [1, 2, 3].map((n) => ({ id: `m${n}`, timestamp: new Date(), attempts: 1, body: { n } })),
    );
    captureLogs();
    const ctx = createExecutionContext();
    await expect(worker.queue(batch as MessageBatch<unknown>, env)).resolves.toBeUndefined();
    const result = await getQueueResult(batch, ctx);
    expect([...result.explicitAcks].sort()).toEqual(["m1", "m2", "m3"]);
  });
});

describe("scheduled(): the hourly cron runs the event sweep", () => {
  beforeAll(async () => {
    // At least one company exists, so the sweep has something to check.
    await connectUser("Cron Company");
  });

  it("runs the sweep to the end inside waitUntil, and logs how many companies it checked", async () => {
    const logs: unknown[][] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void logs.push(args));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ctx = createExecutionContext();
    const controller = createScheduledController({ cron: "17 * * * *", scheduledTime: Date.now() });

    await worker.scheduled(controller, env, ctx);
    // The handler returns at once; the sweep runs in ctx.waitUntil.
    await waitOnExecutionContext(ctx);

    const done = logs.find((args) => args[0] === "event sweep: done");
    expect(done, "the sweep finished").toBeDefined();
    const result = done![1] as { checked: number; announced: number };
    expect(result.checked).toBeGreaterThanOrEqual(1);
    expect(result.announced).toBeGreaterThanOrEqual(0);
  });

  it("finishes even when a company's database can't be reached, and skips only that company", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(String(args[0])));
    // Every company's database points at an address nothing listens on.
    const unreachable = "postgresql://nobody:nothing@127.0.0.1:1/none";
    const brokenEnv = {
      ...env,
      HYPERDRIVE: { ...env.HYPERDRIVE, connectionString: unreachable },
      HYPERDRIVE_DEDICATED_1: { ...env.HYPERDRIVE_DEDICATED_1, connectionString: unreachable },
    } as Env;
    const ctx = createExecutionContext();

    await worker.scheduled(createScheduledController({ cron: "17 * * * *" }), brokenEnv, ctx);
    await expect(waitOnExecutionContext(ctx)).resolves.toBeUndefined();
    expect(errors).toContain("event sweep: company skipped");
  });
});
