import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The database tests talk to your Neon step-20-dev branch, using the strings
// in .dev.vars. Without them (a fresh clone, or CI without the secrets) those
// tests are skipped and everything else still runs offline.
//
// `npm run test:offline` (step 17) runs vitest with `--mode offline`, which
// skips loading .dev.vars on purpose: the run then matches what CI without
// secrets sees, even on a computer that has .dev.vars. (A flag rather than an
// environment variable, so the same script works in PowerShell, cmd and bash.)
const argv = process.argv.join(" ");
const offline = argv.includes("--mode offline") || argv.includes("--mode=offline");
// `npm run test:coverage` passes --coverage (see the timeouts below).
const withCoverage = argv.includes("--coverage");
if (!offline) {
  try {
    process.loadEnvFile(".dev.vars");
  } catch {
    // No .dev.vars: that's fine.
  }
}

// A harmless address for when .dev.vars is missing: the tests that would use
// it are skipped, but the binding must still be a valid URL.
const NO_DATABASE = "postgresql://not-configured:not-configured@localhost:5432/none";
// The test plugin reads the HYPERDRIVE binding from wrangler.jsonc and refuses
// to start without this variable, before the `hyperdrives` option below is
// applied. Setting the placeholder here lets a fresh clone (or a grader) run
// `npm test`: the offline tests run and the database tests are skipped.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??= NO_DATABASE;
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED_1 ??= NO_DATABASE;

// Tests run inside the real Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      // The AI binding always reaches Cloudflare, which needs `wrangler login`
      // and an account. The tests never call it (EMBEDDINGS is "test" below),
      // so it stays offline, and a fresh clone or CI with no Cloudflare login
      // can still run `npm test`.
      remoteBindings: false,
      miniflare: {
        // The Worker's HYPERDRIVE binding connects here in tests: the
        // stockroom_app role on step-20-dev, exactly the role production uses,
        // so the tests see what the deployed server sees.
        hyperdrives: {
          HYPERDRIVE: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ?? NO_DATABASE,
          // The dedicated tenant database (tenant_dedicated_1 on step-20-dev).
          HYPERDRIVE_DEDICATED_1:
            process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED_1 ?? NO_DATABASE,
        },
        bindings: {
          // A test-only secret, so the auth tests never depend on .dev.vars.
          BETTER_AUTH_SECRET: "test-secret-that-is-at-least-32-characters-long",
          // A test-only key for sealed confirmations (src/confirm.ts).
          CONFIRM_STATE_KEY: "test-confirm-key-that-is-at-least-32-characters",
          // Step 20: Stripe for the tests. Never a real key: the Stripe API is
          // stood in for (test/billing.test.ts) and the webhook secret signs
          // the test's own events. Price ids are the test's own.
          STRIPE_SECRET_KEY: "sk_test_onlyForTheTestsNotARealKey000",
          STRIPE_WEBHOOK_SECRET: "whsec_test_only_for_the_tests_not_real",
          STRIPE_PRICE_PRO: "price_testPro",
          STRIPE_PRICE_TEAM: "price_testTeam",
          BILLING_LINK_KEY: "test-billing-link-key-at-least-32-characters",
          // The fake identity provider test/sso.test.ts plays.
          SSO_TRUSTED_ORIGINS: "https://idp.test",
          // The offline test embedder (src/embed.ts): tests never call
          // Workers AI, so they need no network and no Cloudflare account.
          EMBEDDINGS: "test",
          // The owner role, for test setup the Worker's role isn't allowed to
          // do (seeding a test company) and for reading the staging tables.
          // Only tests get it; the Worker never does.
          TEST_OWNER_DATABASE_URL: process.env.DATABASE_URL ?? "",
          TEST_OWNER_DEDICATED_DATABASE_URL: process.env.DATABASE_URL_DEDICATED_1 ?? "",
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
    // Istanbul counts every line it runs, which roughly doubles the run time
    // (887 s plain, 1710 s with coverage on 2026-12-09), so coverage runs get
    // twice the time. Tests that set their own timeout keep it.
    testTimeout: withCoverage ? 60_000 : 30_000,
    // beforeAll hooks sign users up through the full OAuth flow. With every
    // test file running at once that can pass vitest's 10-second hook default.
    hookTimeout: withCoverage ? 60_000 : 30_000,
    // `npm run test:coverage` (step 17): which lines of src/ the tests run.
    // Istanbul, because v8 coverage can't see inside workerd. It's a report
    // to find untested code, not a gate: no threshold fails the run.
    coverage: {
      provider: "istanbul",
      include: ["src/**/*.ts"],
      exclude: ["src/env.d.ts"],
      reporter: ["text-summary", "text", "html"],
      reportsDirectory: "./coverage",
      // A slow test that times out under coverage must not hide the report:
      // `npm test` is the gate, this is only the map of untested code.
      reportOnFailure: true,
    },
  },
});
