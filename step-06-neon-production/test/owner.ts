// The owner role, for tests only. The Worker connects as stockroom_app, which
// can't seed a company or read the staging tables, on purpose. Tests that need
// to (set up data, or inspect the schema itself) use this connection instead.
import { env } from "cloudflare:workers";
import postgres from "postgres";

// The database tests run only when .dev.vars has the connection strings.
export const hasDatabase = Boolean(env.TEST_OWNER_DATABASE_URL);

export function owner(): postgres.Sql {
  return postgres(env.TEST_OWNER_DATABASE_URL, { max: 1, fetch_types: false, onnotice: () => {} });
}
