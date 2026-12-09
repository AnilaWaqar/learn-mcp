import type { AuthInfo } from "@modelcontextprotocol/server";
import type { JWTPayload } from "jose";
import { mcpResourceUrl, resourceMetadataUrl } from "./auth-options";
import { grantedScopes } from "./scopes";
import type { TenantContext } from "./tenant";

// Carries the tenant context from the HTTP layer (index.ts) to the MCP server
// factory. The MCP SDK passes AuthInfo through, and we keep the tenant in its
// `extra` field. Who the tenant is gets worked out in src/tenant.ts.

export function toAuthInfo(token: string, claims: JWTPayload, tenant: TenantContext, origin: string): AuthInfo {
  return {
    token,
    clientId: tenant.clientId,
    // The scopes this connection was granted. The SDK's requireScopes checks
    // each tool's scope against them (src/scopes.ts).
    scopes: [...grantedScopes(claims)],
    expiresAt: claims.exp,
    // The resource the token is for (requireMcpAuth already checked it), and
    // where its metadata lives: a scope refusal's WWW-Authenticate points there.
    resource: new URL(mcpResourceUrl(origin)),
    resourceMetadataUrl: resourceMetadataUrl(origin),
    // The Worker's own origin too: Better Auth needs it to manage members.
    extra: { tenant, origin },
  };
}

export function tenantFromAuthInfo(authInfo: AuthInfo | undefined): TenantContext {
  const tenant = authInfo?.extra?.tenant;
  // Only index.ts builds AuthInfo, after resolveTenant succeeded, so a missing
  // tenant is a bug in our own wiring, never a client mistake.
  if (!tenant) throw new Error("MCP request reached the server without a verified tenant");
  return tenant as TenantContext;
}

export function originFromAuthInfo(authInfo: AuthInfo | undefined): string {
  const origin = authInfo?.extra?.origin;
  if (typeof origin !== "string") throw new Error("MCP request reached the server without its origin");
  return origin;
}
