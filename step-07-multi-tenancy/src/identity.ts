import type { AuthInfo } from "@modelcontextprotocol/server";
import type { JWTPayload } from "jose";
import { ORG_CLAIM } from "./auth-options";
import { findRole, type Role } from "./membership";

// Who is calling, as every tool sees it. Built once per request from the
// verified access token plus one lookup in D1. Tools never take a user or
// company ID as an argument: they only ever act for this caller.
export interface Caller {
  userId: string;
  orgId: string; // the company the user chose when they connected
  role: Role; // looked up on this request, not copied from the token
  clientId: string; // the app that holds the token, e.g. Claude or ChatGPT
}

export type CallerResult = { ok: true; caller: Caller } | { ok: false; status: 401 | 403; message: string };

// `claims` have already been checked by requireMcpAuth (signature, issuer,
// audience and expiry), so here we only read them.
export async function resolveCaller(db: D1Database, claims: JWTPayload): Promise<CallerResult> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  const clientId = claims.azp;
  if (typeof userId !== "string" || typeof orgId !== "string" || typeof clientId !== "string") {
    // A token from this server always has these, so one without them is
    // malformed: the client should sign in again.
    return { ok: false, status: 401, message: "The access token is missing its user or company. Sign in again." };
  }

  // The token says which company; D1 says whether the user is still in it.
  const role = await findRole(db, userId, orgId);
  if (!role) {
    return { ok: false, status: 403, message: "You're no longer a member of this company. Ask its admin to add you back." };
  }
  return { ok: true, caller: { userId, orgId, role, clientId } };
}

// The MCP SDK passes AuthInfo from the HTTP layer to the server factory.
// We carry the caller in its `extra` field.
export function toAuthInfo(token: string, claims: JWTPayload, caller: Caller): AuthInfo {
  return {
    token,
    clientId: caller.clientId,
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
    expiresAt: claims.exp,
    extra: { caller },
  };
}

export function callerFromAuthInfo(authInfo: AuthInfo | undefined): Caller {
  const caller = authInfo?.extra?.caller;
  // Only index.ts builds AuthInfo, after resolveCaller succeeded, so a missing
  // caller is a bug in our own wiring, never a client mistake.
  if (!caller) throw new Error("MCP request reached the server without a verified caller");
  return caller as Caller;
}
