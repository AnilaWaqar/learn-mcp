// Bindings that exist only in the test runtime (see vitest.config.ts).
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    // The owner role's connection string, for test setup only.
    TEST_OWNER_DATABASE_URL: string;
    // The same for the dedicated tenant database (tenant_dedicated_1).
    TEST_OWNER_DEDICATED_DATABASE_URL: string;
  }
}
