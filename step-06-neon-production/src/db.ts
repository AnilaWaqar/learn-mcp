// How the Worker talks to Neon, the business database. (Sign-in data stays in
// D1; see auth.ts.)
//
// Through Hyperdrive. A Worker can't keep a database connection open between
// requests, so without a pool every tool call would pay for a fresh TCP + TLS
// + Postgres login to Neon, several round trips before the first query. And
// many busy Workers each opening connections can exhaust the database's
// connection limit. Hyperdrive sits close to the Worker and keeps a warm pool
// of connections to Neon, so each request borrows one in a few milliseconds.
//
// The driver is postgres.js, one of the two Hyperdrive supports. It writes SQL
// as a tagged template, sql`... ${value}`, where each ${value} is sent as a
// parameter, never pasted into the SQL text.
import postgres from "postgres";

export type Sql = postgres.Sql;
// A connection inside a transaction: what forTenant (src/tenant.ts) hands to
// every query.
export type Tx = postgres.TransactionSql;

// Called per request: Workers don't allow one request to reuse another's
// connection, and creating the client is cheap because Hyperdrive holds the
// real connections. The connection string comes from the HYPERDRIVE binding:
// in production it points at Hyperdrive (which logs in as stockroom_app); under
// wrangler dev and the tests, at the local branch from .dev.vars.
export function database(env: Env): Sql {
  return postgres(env.HYPERDRIVE.connectionString, {
    // Workers limit how many outside connections one request may open.
    max: 5,
    // Skip the extra query that looks up custom types: we use none.
    fetch_types: false,
    // Keep prepared statements on: the Hyperdrive docs warn that turning
    // them off can make queries hang through its pool.
    prepare: true,
  });
}
