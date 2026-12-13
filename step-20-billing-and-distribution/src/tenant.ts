// The tenant module: who a request is for, worked out once, at the start of
// every MCP request, and handed to every tool. Every later step reuses it for
// KV keys, Durable Object names and background messages (book lessons 18.10
// and 18.12, and TENANCY.md).
//
// The rules it keeps:
// - The company comes only from the verified token. The user chose it when
//   they connected, and a token speaks for that one company for its whole
//   life. No tool takes a company or user ID as input.
// - Membership decides WHICH company's data a call may touch; the role
//   decides WHAT the call may do there. Both are read from the database on
//   every request, so a removed member or a demoted admin loses access on
//   their next call, not when their token runs out.
import type { JWTPayload } from "jose";
import { ORG_CLAIM } from "./auth-options";
import { findMembership, type Role, type Tier } from "./membership";

export type { Tier } from "./membership";

export interface TenantContext {
  orgId: string; // the company, from the token
  userId: string; // the person, from the token
  role: Role; // read from the membership table on this request
  // Where the company's data lives (TENANCY.md), from the tenant catalog.
  // Only the tenant router (src/tenant-db.ts) reads these two; tools never do.
  tier: Tier;
  databaseBinding: string;
  requestId: string; // ties together everything this request does, for logs and background work
  clientId: string; // the app holding the token, e.g. Claude or ChatGPT
}

export type TenantResult = { ok: true; tenant: TenantContext } | { ok: false; status: 401 | 403; message: string };

// `claims` have already been checked by requireMcpAuth (signature, issuer,
// audience and expiry), so here we only read them.
export async function resolveTenant(db: D1Database, claims: JWTPayload, requestId: string): Promise<TenantResult> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  const clientId = claims.azp;
  if (typeof userId !== "string" || typeof orgId !== "string" || typeof clientId !== "string") {
    // A token from this server always has these, so one without them is
    // malformed: the client should sign in again.
    return { ok: false, status: 401, message: "The access token is missing its user or company. Sign in again." };
  }

  // The token says which company; the membership table says whether the user
  // is still in it and in which role, and the tenant catalog where the
  // company's data lives. One query for all three.
  const membership = await findMembership(db, userId, orgId);
  if (!membership) {
    return { ok: false, status: 403, message: "You're no longer a member of this company. Ask its admin to add you back." };
  }
  const { role, tier, databaseBinding } = membership;
  return { ok: true, tenant: { orgId, userId, role, tier, databaseBinding, requestId, clientId } };
}

// A Workers KV key that starts with the company, e.g.
// tenantKey(tenant, "settings") is "org:<orgId>:settings". Two companies can
// never share an entry. Each part is URI-encoded, so a part that contains ":"
// can't pretend to be a different key; parts must not be empty.
export function tenantKey(tenant: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (!tenant.orgId) throw new Error("tenantKey needs the caller's company");
  if (parts.length === 0 || parts.some((part) => part === "")) throw new Error("tenantKey needs non-empty parts");
  return ["org", tenant.orgId, ...parts.map(encodeURIComponent)].join(":");
}

// A Durable Object name (step 11 on). Per-person state, such as a draft order
// or a rate limit, is named after the company AND the person; company-wide
// state after the company alone. Always from the verified tenant, never from
// tool input.
export function tenantObjectName(
  tenant: Pick<TenantContext, "orgId"> & { userId?: string },
  scope: "user" | "company" = "user",
): string {
  if (!tenant.orgId) throw new Error("tenantObjectName needs the caller's company");
  // Company-wide state (step 20's usage counter) needs only the company: the
  // Stripe webhook has a company but no person.
  if (scope === "company") return `org:${tenant.orgId}`;
  if (!tenant.userId) throw new Error("tenantObjectName needs the caller's company and user");
  return `org:${tenant.orgId}:user:${tenant.userId}`;
}

// What every queue message, Workflow run, task and event carries from step 12
// on. The handler re-checks the person's membership and role before it acts,
// because they may have been removed or demoted since the work started.
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function tenantEnvelope(tenant: TenantContext): TenantEnvelope {
  return { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId };
}
