// The tenant router: the one place that turns a tenant context into a
// database connection, and tells Postgres which company a tool call is for.
//
// Two tiers (TENANCY.md):
// - shared: most companies, in the shared database through the HYPERDRIVE
//   binding, kept apart by row-level security;
// - dedicated: a company with its own Neon database, through its own
//   Hyperdrive binding (HYPERDRIVE_DEDICATED_1, ...).
// Both get the same tables, the same migrations and the same row-level
// security, so the tools run exactly the same SQL and never know which tier
// they're on. In a dedicated database RLS is a second line of defence: even if
// the router were wrong, the company setting still filters every row.
import { connect, type Sql, type Tx } from "./db";
import { span } from "./observability";
import type { TenantContext } from "./tenant";

// What tools get: "run this work for my company". Nothing else about the
// database, its tier or its connection reaches them.
export type TenantRunner = <T>(work: (tx: Tx) => Promise<T>) => Promise<T>;

// Dedicated databases are bound as HYPERDRIVE_DEDICATED_<name>. Checking the
// name means a catalog mistake can't send a dedicated company to the shared
// database, or to some other binding of the Worker.
const DEDICATED_BINDING = /^HYPERDRIVE_DEDICATED_[A-Z0-9_]+$/;

function isHyperdrive(value: unknown): value is Hyperdrive {
  return typeof value === "object" && value !== null && typeof (value as Hyperdrive).connectionString === "string";
}

// Which Hyperdrive binding serves this company. Throws (and the tool reports a
// safe "try again" error) rather than ever falling back to another database.
export function hyperdriveFor(env: Env, tenant: Pick<TenantContext, "tier" | "databaseBinding">): Hyperdrive {
  if (tenant.tier === "shared") return env.HYPERDRIVE;
  const binding = (env as unknown as Record<string, unknown>)[tenant.databaseBinding];
  if (!DEDICATED_BINDING.test(tenant.databaseBinding) || !isHyperdrive(binding)) {
    throw new Error(`No dedicated database binding named ${tenant.databaseBinding}`);
  }
  return binding;
}

export function tenantDatabase(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">,
  { readOnly = false }: { readOnly?: boolean } = {},
): TenantRunner {
  // The connection is made on the first query, so tools/list never touches a
  // database.
  return (work) => forTenant(connect(hyperdriveFor(env, tenant)), tenant.orgId, work, readOnly);
}

// Sets the company for one transaction and runs the work in it.
//
// Row-level security (migration 0008) shows the Worker's role only the rows
// whose org_id equals the setting app.tenant_id. Three rules (book lesson 19.9):
// - The company comes from the verified token (tenant.orgId), never from a
//   tool's input.
// - It's passed as a PARAMETER ($1), not pasted into the SQL text.
// - set_config(..., true) sets it for THIS transaction only. Hyperdrive hands
//   connections from one request to the next; a session-wide setting could
//   follow a connection into another company's request. A transaction-only
//   one is gone the moment the transaction ends.
//
// Every query in src/sales.ts takes a Tx (a transaction) rather than a plain
// connection, so the type checker refuses a query that isn't run through here.
//
// readOnly (step 16): a READ ONLY transaction, for work that must not write
// anything, such as the hourly sweep, which runs as a service identity with
// no person behind it. Postgres itself then refuses any INSERT, UPDATE or
// DELETE, whatever the code above it does.
export async function forTenant<T>(sql: Sql, orgId: string, work: (tx: Tx) => Promise<T>, readOnly = false): Promise<T> {
  if (!orgId) throw new Error("forTenant needs the caller's company");
  const body = async (tx: Tx) => {
    await tx`SELECT set_config('app.tenant_id', ${orgId}, true)`;
    return work(tx);
  };
  // One span per transaction (step 17): the trace shows how long each
  // company's database work took. Only the company ID and the mode go on it,
  // never a query's text or its values.
  return span("db.transaction", { orgId, readOnly }, () =>
    (readOnly ? sql.begin("read only", body) : sql.begin(body)) as Promise<T>,
  );
}
