// The one place that tells Postgres which company a tool call is for.
//
// Row-level security (migration 0008) shows the Worker's role only the rows
// whose org_id equals the setting app.tenant_id. forTenant opens a
// transaction, sets that to the caller's company, runs the tool's queries and
// commits (or rolls everything back if they throw).
//
// Three rules it keeps (book lesson 19.9):
// - The company comes from the verified token (caller.orgId), never from a
//   tool's input.
// - It's passed as a PARAMETER ($1), not pasted into the SQL text.
// - set_config(..., true) sets it for THIS transaction only. Hyperdrive hands
//   connections from one request to the next; a session-wide setting could
//   follow a connection into another company's request. A transaction-only
//   one is gone the moment the transaction ends.
//
// Every query in src/sales.ts takes a Tx (a transaction) rather than a plain
// connection, so the type checker refuses a query that isn't run through here.
import type { Sql, Tx } from "./db";

export async function forTenant<T>(sql: Sql, orgId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  if (!orgId) throw new Error("forTenant needs the caller's company");
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${orgId}, true)`;
    return work(tx);
  }) as Promise<T>;
}
