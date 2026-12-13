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

// Every current member of a company, as ids, for delivering events (step 15).
// Read from D1 at delivery time: this IS the authority check, so someone
// removed since they subscribed is simply not in the list. joinedAt lets the
// delivery skip subscriptions made before a member was last (re-)added.
export async function listMemberIds(db: D1Database, orgId: string): Promise<{ userId: string; joinedAt: number }[]> {
  const { results } = await db
    .prepare(`SELECT "userId" AS userId, "createdAt" AS joinedAt FROM "member" WHERE "organizationId" = ?1 LIMIT 1000`)
    .bind(orgId)
    .all<{ userId: string; joinedAt: unknown }>();
  return results.map((row) => {
    const time = new Date(typeof row.joinedAt === "number" ? row.joinedAt : String(row.joinedAt)).getTime();
    return { userId: row.userId, joinedAt: Number.isNaN(time) ? 0 : time };
  });
}

// Every company and where its data lives, for the hourly event sweep. A
// company with no catalog row is on the shared tier.
export async function listCompanies(db: D1Database): Promise<{ orgId: string; tier: Tier; databaseBinding: string }[]> {
  const { results } = await db
    .prepare(
      `SELECT o."id" AS orgId, coalesce(t."tier", 'shared') AS tier, coalesce(t."database_binding", 'HYPERDRIVE') AS databaseBinding
         FROM "organization" o LEFT JOIN "tenants" t ON t."org_id" = o."id"
        LIMIT 5000`,
    )
    .all<{ orgId: string; tier: Tier; databaseBinding: string }>();
  return results;
}

// ---------------------------------------------------------------------------
// The user's companies, for list_my_companies and the company picker that
// appears at sign-in when someone belongs to more than one.

export interface MyCompany {
  orgId: string; // used by the server only; tools never show or accept it
  name: string;
  role: Role;
}

export async function listMyCompanies(db: D1Database, userId: string): Promise<MyCompany[]> {
  const { results } = await db
    .prepare(
      `SELECT o."id" AS orgId, o."name" AS name, m."role" AS role
         FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
        WHERE m."userId" = ?1
        ORDER BY m."createdAt"
        LIMIT ?2`,
    )
    .bind(userId, MEMBER_LIST_LIMIT)
    .all<{ orgId: string; name: string; role: string }>();
  return results.map((row) => ({ orgId: row.orgId, name: row.name, role: toRole(row.role) }));
}

// Where one company's data lives, from the tenant catalog alone (no member
// needed). Background work uses it (step 12): when the person who started an
// import has been removed, there's no membership left to read the tier from,
// but the import must still be marked refused in the right database.
export async function findCompanyTier(db: D1Database, orgId: string): Promise<Pick<Membership, "tier" | "databaseBinding">> {
  const row = await db
    .prepare(`SELECT "tier" AS tier, "database_binding" AS databaseBinding FROM "tenants" WHERE "org_id" = ?1 LIMIT 1`)
    .bind(orgId)
    .first<{ tier: Tier; databaseBinding: string }>();
  return row ? { tier: row.tier, databaseBinding: row.databaseBinding } : { tier: "shared", databaseBinding: "HYPERDRIVE" };
}

export async function isMember(db: D1Database, userId: string, orgId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS one FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2 LIMIT 1`)
    .bind(userId, orgId)
    .first();
  return row !== null;
}

export async function countCompanies(db: D1Database, userId: string): Promise<number> {
  const row = await db
    .prepare(`SELECT count(*) AS n FROM "member" WHERE "userId" = ?1`)
    .bind(userId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

// ---------------------------------------------------------------------------
// For invite_member and remove_member.

// A user account by email (emails are stored lower-case by Better Auth).
export async function findUserIdByEmail(db: D1Database, email: string): Promise<string | null> {
  const row = await db
    .prepare(`SELECT "id" FROM "user" WHERE lower("email") = lower(?1) LIMIT 1`)
    .bind(email)
    .first<{ id: string }>();
  return row?.id ?? null;
}

export interface CompanyMembership {
  memberId: string;
  userId: string;
  role: Role;
}

// Someone's membership of ONE company, by their email.
export async function findMemberByEmail(db: D1Database, orgId: string, email: string): Promise<CompanyMembership | null> {
  const row = await db
    .prepare(
      `SELECT m."id" AS memberId, m."userId" AS userId, m."role" AS role
         FROM "member" m JOIN "user" u ON u."id" = m."userId"
        WHERE m."organizationId" = ?1 AND lower(u."email") = lower(?2)
        LIMIT 1`,
    )
    .bind(orgId, email)
    .first<{ memberId: string; userId: string; role: string }>();
  return row ? { memberId: row.memberId, userId: row.userId, role: toRole(row.role) } : null;
}

export async function countAdmins(db: D1Database, orgId: string): Promise<number> {
  const { results } = await db
    .prepare(`SELECT "role" FROM "member" WHERE "organizationId" = ?1`)
    .bind(orgId)
    .all<{ role: string }>();
  return results.filter((row) => toRole(row.role) === "admin").length;
}

// A stored role names an admin ("admin" or "owner", possibly in a list such as
// "member,admin"), in SQL, the same rule as toRole above.
const IS_ADMIN_SQL = `((',' || replace("role", ' ', '') || ',') LIKE '%,admin,%' OR (',' || replace("role", ' ', '') || ',') LIKE '%,owner,%')`;

// Removes one membership, unless it is the company's last admin, in ONE
// statement (step 16). Counting admins and then deleting, in two steps, let
// two admins remove each other at the same moment and leave the company with
// none; D1 runs a single statement atomically, so the count and the delete
// can't be split. Returns whether the row was removed.
export async function removeMemberUnlessLastAdmin(db: D1Database, memberId: string, orgId: string): Promise<boolean> {
  const result = await db
    .prepare(
      `DELETE FROM "member"
        WHERE "id" = ?1 AND "organizationId" = ?2
          AND (NOT ${IS_ADMIN_SQL}
               OR (SELECT count(*) FROM "member" WHERE "organizationId" = ?2 AND ${IS_ADMIN_SQL}) > 1)`,
    )
    .bind(memberId, orgId)
    .run();
  return result.meta.changes > 0;
}

// ---------------------------------------------------------------------------
// Invitations (step 16). Adding someone to a company needs THEIR yes: an
// admin's invite_member only creates an invitation (Better Auth's own
// "invitation" table), and the person accepts it themselves. So nobody can be
// put into a company they didn't choose, and invite_member answers the same
// way whether or not an email has an account here (no enumeration).

export const INVITATION_DAYS = 7;
export const INVITATION_LIST_LIMIT = 20;

export interface Invitation {
  invitationId: string;
  orgId: string;
  company: string; // the company's name: text its creator chose (untrusted)
  role: Role;
  invitedBy: string; // the inviter's display name (untrusted)
  expiresAt: string;
}

const isLive = (status: string, expiresAt: unknown) =>
  status === "pending" && new Date(toIsoDate(expiresAt)).getTime() > Date.now();

// Creates (or renews) the company's invitation for one email. A pending one
// for the same email is updated rather than duplicated. Returns its id.
export async function upsertInvitation(
  db: D1Database,
  invite: { orgId: string; email: string; role: Role; inviterId: string },
): Promise<string> {
  const email = invite.email.toLowerCase();
  const expiresAt = new Date(Date.now() + INVITATION_DAYS * 86_400_000).toISOString();
  const existing = await db
    .prepare(`SELECT "id" FROM "invitation" WHERE "organizationId" = ?1 AND lower("email") = ?2 AND "status" = 'pending' LIMIT 1`)
    .bind(invite.orgId, email)
    .first<{ id: string }>();
  if (existing) {
    await db
      .prepare(`UPDATE "invitation" SET "role" = ?2, "expiresAt" = ?3, "inviterId" = ?4 WHERE "id" = ?1`)
      .bind(existing.id, invite.role, expiresAt, invite.inviterId)
      .run();
    return existing.id;
  }
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId")
       VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7)`,
    )
    .bind(id, invite.orgId, email, invite.role, expiresAt, new Date().toISOString(), invite.inviterId)
    .run();
  return id;
}

// The live invitations addressed to this person's own email (from their
// account, never from tool input), newest first.
export async function listInvitationsFor(db: D1Database, userId: string): Promise<Invitation[]> {
  const { results } = await db
    .prepare(
      `SELECT i."id" AS invitationId, i."organizationId" AS orgId, o."name" AS company, i."role" AS role,
              i."status" AS status, i."expiresAt" AS expiresAt, inviter."name" AS invitedBy
         FROM "user" u
         JOIN "invitation" i ON lower(i."email") = lower(u."email")
         JOIN "organization" o ON o."id" = i."organizationId"
         JOIN "user" inviter ON inviter."id" = i."inviterId"
        WHERE u."id" = ?1 AND i."status" = 'pending'
        ORDER BY i."createdAt" DESC
        LIMIT ?2`,
    )
    .bind(userId, INVITATION_LIST_LIMIT)
    .all<{ invitationId: string; orgId: string; company: string; role: string | null; status: string; expiresAt: unknown; invitedBy: string }>();
  return results
    .filter((row) => isLive(row.status, row.expiresAt))
    .map((row) => ({
      invitationId: row.invitationId,
      orgId: row.orgId,
      company: row.company,
      role: toRole(row.role ?? "member"),
      invitedBy: row.invitedBy,
      expiresAt: toIsoDate(row.expiresAt),
    }));
}

// One live invitation, only if it is addressed to this person.
export async function findInvitationFor(db: D1Database, invitationId: string, userId: string): Promise<Invitation | null> {
  return (await listInvitationsFor(db, userId)).find((invitation) => invitation.invitationId === invitationId) ?? null;
}

// Moves a pending invitation to accepted or rejected, once: false if it was
// no longer pending (answered already, perhaps by a second call at the same
// moment).
export async function answerInvitation(db: D1Database, invitationId: string, status: "accepted" | "rejected"): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE "invitation" SET "status" = ?2 WHERE "id" = ?1 AND "status" = 'pending'`)
    .bind(invitationId, status)
    .run();
  return result.meta.changes > 0;
}

// Puts an accepted invitation back to pending, when joining the company then
// failed, so the person can try again.
export async function reopenInvitation(db: D1Database, invitationId: string): Promise<void> {
  await db.prepare(`UPDATE "invitation" SET "status" = 'pending' WHERE "id" = ?1 AND "status" = 'accepted'`).bind(invitationId).run();
}

// ---------------------------------------------------------------------------
// The Stripe lookup (step 20, auth-migrations/0005_stripe_lookup.sql): which
// company a Checkout session or subscription belongs to, written by the
// server itself and read by the webhook, which has no signed-in user.

// Records the company for one Stripe id. A Stripe id already recorded for
// another company is never moved: the first record stands.
export async function recordStripeOwner(db: D1Database, stripeId: string, orgId: string): Promise<void> {
  await db.prepare(`INSERT INTO "stripe_lookup" ("stripe_id", "org_id") VALUES (?1, ?2) ON CONFLICT ("stripe_id") DO NOTHING`).bind(stripeId, orgId).run();
}

// The company recorded for one exact Stripe id, or null.
export async function findStripeOwner(db: D1Database, stripeId: string): Promise<string | null> {
  const row = await db.prepare(`SELECT "org_id" AS orgId FROM "stripe_lookup" WHERE "stripe_id" = ?1 LIMIT 1`).bind(stripeId).first<{ orgId: string }>();
  return row?.orgId ?? null;
}
