// Reads from Better Auth's tables in D1: who belongs to which company, and in
// which role. These run on every MCP request, so a member who is removed or
// demoted loses access on their very next call, not when their token expires.

export type Role = "admin" | "member";

export interface CompanyMember {
  name: string;
  email: string;
  role: Role;
  joinedAt: string;
}

// Better Auth stores a member's role as text, and one member can hold several
// roles ("admin,member"). This step has two: an admin (or the owner, if one
// is ever added) may manage the company; everyone else is a member.
function toRole(stored: string): Role {
  const roles = stored.split(",").map((role) => role.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

// Dates are stored as ISO text or as milliseconds, depending on the driver.
function toIsoDate(value: unknown): string {
  const date = new Date(typeof value === "number" ? value : String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

// Where a company's business data lives: shared tables, or its own database.
export type Tier = "shared" | "dedicated";

export interface Membership {
  role: Role;
  tier: Tier;
  databaseBinding: string; // the Worker's Hyperdrive binding for that database
}

// The caller's role in one company and where that company's data lives, or
// null if they aren't a member of it. One query: the tenant catalog
// (auth-migrations/0003_tenants.sql) is joined in, so routing costs no extra
// round trip. A company with no catalog row is on the shared tier.
export async function findMembership(db: D1Database, userId: string, orgId: string): Promise<Membership | null> {
  const row = await db
    .prepare(
      `SELECT m."role" AS role, t."tier" AS tier, t."database_binding" AS databaseBinding
         FROM "member" m LEFT JOIN "tenants" t ON t."org_id" = m."organizationId"
        WHERE m."userId" = ?1 AND m."organizationId" = ?2
        LIMIT 1`,
    )
    .bind(userId, orgId)
    .first<{ role: string; tier: Tier | null; databaseBinding: string | null }>();
  if (!row) return null;
  return {
    role: toRole(row.role),
    tier: row.tier ?? "shared",
    databaseBinding: row.databaseBinding ?? "HYPERDRIVE",
  };
}

// The company a user joined first. A new session starts in this company.
export async function firstCompanyId(db: D1Database, userId: string): Promise<string | null> {
  const row = await db
    .prepare(`SELECT "organizationId" FROM "member" WHERE "userId" = ?1 ORDER BY "createdAt" LIMIT 1`)
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId ?? null;
}

// Everyone in one company, oldest member first. Capped, so a big company
// can't flood the model's context; step 6 adds paging to tools like this.
export const MEMBER_LIST_LIMIT = 100;

export async function listMembers(db: D1Database, orgId: string): Promise<CompanyMember[]> {
  const { results } = await db
    .prepare(
      `SELECT u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS joinedAt
         FROM "member" m JOIN "user" u ON u."id" = m."userId"
        WHERE m."organizationId" = ?1
        ORDER BY m."createdAt"
        LIMIT ?2`,
    )
    .bind(orgId, MEMBER_LIST_LIMIT)
    .all<{ name: string; email: string; role: string; joinedAt: unknown }>();
  return results.map((row) => ({
    name: row.name,
    email: row.email,
    role: toRole(row.role),
    joinedAt: toIsoDate(row.joinedAt),
  }));
}
