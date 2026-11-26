import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests run inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // A test-only secret, so the tests never need a .dev.vars file.
          BETTER_AUTH_SECRET: "test-secret-that-is-at-least-32-characters-long",
          // The D1 schema, read here in Node and applied in test/setup.ts.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
    // The first request in each test file loads the MCP SDK, the agents
    // package and Better Auth into workerd, which can take more than vitest's
    // default 5 seconds.
    testTimeout: 30_000,
  },
});
