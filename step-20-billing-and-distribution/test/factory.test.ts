import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectUser, type ConnectedUser } from "./auth";
import { toolCall } from "./mcp";

// Wrap the real createServer in a spy, so the test can count how often the
// handler builds a server while the tools still behave normally.
vi.mock("../src/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/server")>();
  return { createServer: vi.fn(original.createServer) };
});

// This test imports the Worker and calls its fetch() directly: only this
// import sees the spy, not the copy the runtime serves to exports.default.
// By the time this file runs, the Worker's modules are already loaded (with
// the real server.ts), so a plain top-level import would get that copy. We
// drop the module cache and import a fresh copy, which picks up the mock.
let worker: (typeof import("../src/index"))["default"];
let createServer: (typeof import("../src/server"))["createServer"];

describe("server factory", () => {
  let user: ConnectedUser;
  beforeAll(async () => {
    vi.resetModules();
    worker = (await import("../src/index")).default;
    createServer = (await import("../src/server")).createServer;

    // Sign in through this file's own copy of the Worker, the one that sees the spy.
    user = await connectUser("Factory tester", {
      fetchWorker: (request) => worker.fetch(request, env, createExecutionContext()),
    });
  });

  beforeEach(() => {
    // Forget any call made when the Worker module was first loaded.
    vi.mocked(createServer).mockClear();
  });

  it("builds a new McpServer for every request", async () => {
    const count = 20;
    const responses = await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(toolCall(i + 1, "list_company_members", {}, user.token), env, ctx);
        await waitOnExecutionContext(ctx);
        return response;
      }),
    );
    responses.forEach((response) => expect(response.status).toBe(200));

    // One factory call per request. A server shared at module level would show 0 here.
    const spy = vi.mocked(createServer);
    expect(spy).toHaveBeenCalledTimes(count);

    // And every request got its own server object, not the same one handed out again.
    const servers = spy.mock.results.map((result) => result.value);
    expect(new Set(servers).size).toBe(count);
  });
});
