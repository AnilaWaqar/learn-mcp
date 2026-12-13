// Used only by `npm run auth:schema`, never deployed. Better Auth's CLI loads
// this file to work out which tables our plugins need, and writes the whole
// schema as SQL to scripts/schema.generated.sql. That file is a reference:
// when a plugin or option adds a table, compare it with auth-migrations/ and put
// only the new tables in a new numbered migration (as 0002_rate_limit.sql
// does), because Wrangler never re-runs a migration it has already applied.
// The in-memory SQLite database just tells the CLI to write SQLite (D1's
// dialect); nothing is stored in it.
import { betterAuth } from "better-auth";
import { DatabaseSync } from "node:sqlite";
import { sharedAuthOptions } from "../src/auth-options";

export const auth = betterAuth({
  ...sharedAuthOptions("http://localhost:8787"),
  database: new DatabaseSync(":memory:"),
  secret: "schema-generation-only-not-a-real-secret",
});
