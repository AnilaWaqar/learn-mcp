import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The database tests talk to your Neon dev branch, using DATABASE_URL from
// .dev.vars. Without it (a fresh clone, or CI without the secret) those tests
// are skipped and everything else still runs offline.
try {
  process.loadEnvFile(".dev.vars");
} catch {
  // No .dev.vars: that's fine.
}

// Tests run inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // A test-only secret, so the auth tests never depend on .dev.vars.
          BETTER_AUTH_SECRET: "test-secret-that-is-at-least-32-characters-long",
          DATABASE_URL: process.env.DATABASE_URL ?? "",
          // The D1 schema, read here in Node and applied in test/setup.ts.
          TEST_MIGRATIONS: await readD1Migrations("./auth-migrations"),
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
    // beforeAll hooks sign users up through the full OAuth flow. With every
    // test file running at once that can pass vitest's 10-second hook default.
    hookTimeout: 30_000,
  },
});
