// Runs before each test file: gives the local D1 database the auth schema.
// applyD1Migrations skips migrations that are already applied, so running it
// for every file is safe.
import { applyD1Migrations, env } from "cloudflare:test";

await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
