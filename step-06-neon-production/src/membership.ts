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

// The caller's role in one company, or null if they aren't a member of it.
export async function findRole(db: D1Database, userId: string, orgId: string): Promise<Role | null> {
  const row = await db
    .prepare(`SELECT role FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2 LIMIT 1`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  return row ? toRole(row.role) : null;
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
