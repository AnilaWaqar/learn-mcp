import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/server";
import worker from "../src/index";
import { greetRequest } from "./mcp";

// Wrap the real createServer in a spy, so the test can count how often the
// handler builds a server while the tools still behave normally.
vi.mock("../src/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/server")>();
  return { createServer: vi.fn(original.createServer) };
});

// This test imports the Worker and calls its fetch() directly: only this
// import sees the spy, not the copy the runtime serves to exports.default.
describe("server factory", () => {
  beforeEach(() => {
    // Forget any call made when the Worker module was first loaded.
    vi.mocked(createServer).mockClear();
  });

  it("builds a new McpServer for every request", async () => {
    const count = 20;
    const responses = await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(greetRequest(i + 1, `Learner${i}`), env, ctx);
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
