import { OAuthError, OAuthErrorCode, bearerAuthChallengeResponse, requireScopes, type McpServer } from "@modelcontextprotocol/server";

// OAuth scopes per tool (step 16, prompt 3; SECURITY.md R4).
//
// Two independent checks guard every tool (book lesson 18.4, two guards):
//
//   1. The SCOPE: what this connection (this client, with this user's consent)
//      may do at all. It is in the access token's `scope` claim, chosen when
//      the user connected, and checked here on every request, before the tool
//      runs. A token without the scope gets HTTP 403 with an RFC 6750
//      `insufficient_scope` challenge naming the scopes it needs, so the
//      client can ask the user to connect again with them (step-up).
//   2. The ROLE: what this PERSON may do in this company RIGHT NOW. It is read
//      from the membership table in D1 on every request (src/tenant.ts), never
//      from the token, so a demotion or removal takes effect on the next call.
//      The admin tools check it themselves and answer "only admins can...".
//
// Neither replaces the other. An admin scope in a member's token doesn't make
// them an admin (the role check refuses), and an admin's token that was only
// granted read access can't write (the scope check refuses).

export const SCOPES = {
  // Read the company's sales data, reports, events, documents and settings.
  read: "stockroom:read",
  // Create orders and drafts, start and cancel reports, subscribe to events.
  write: "stockroom:write",
  // Admin tools: members, company settings and playbook, policy documents,
  // bulk imports, report approval. The admin ROLE is still required too.
  admin: "stockroom:admin",
} as const;

export type StockroomScope = (typeof SCOPES)[keyof typeof SCOPES];

// Every scope this server knows, in the order a client should ask for them.
// The auth server offers them (auth-options.ts), the protected resource
// metadata advertises them, and the 401 challenge names them all, so Claude
// and ChatGPT ask for all three when they connect (the learner's choice in
// NOTES.md: admin tools must work in those clients without a step-up).
export const STOCKROOM_SCOPES: readonly [StockroomScope, ...StockroomScope[]] = [SCOPES.read, SCOPES.write, SCOPES.admin];

// What each scope means, in words the consent page shows the user.
export const SCOPE_DESCRIPTIONS: Record<StockroomScope, string> = {
  [SCOPES.read]: "read your company's sales data, reports, events and documents",
  [SCOPES.write]: "create orders and drafts, start or cancel reports, and subscribe to events",
  [SCOPES.admin]: "admin tasks (members, settings, playbook, documents, imports, approvals) if you are an admin",
};

// The ONE table of which scope each tool needs. A tool that isn't listed
// can't be registered at all (requireToolScopes throws when the server is
// built), so a new tool can't ship without someone deciding its scope.
//
// A test (test/scopes.test.ts) checks this table against what the server
// lists: read tools are marked read-only, write and admin tools aren't (apart
// from list_company_members, an admin-only read), and nothing is missing.
export const TOOL_SCOPES: Record<string, StockroomScope> = {
  // Reading, any member
  list_my_companies: SCOPES.read,
  get_company_settings: SCOPES.read,
  describe_schema: SCOPES.read,
  answer_business_question: SCOPES.read,
  compare_designs: SCOPES.read,
  list_orders: SCOPES.read,
  get_sales_summary: SCOPES.read,
  show_dashboard: SCOPES.read,
  get_sales_forecast: SCOPES.read,
  open_order_form: SCOPES.read,
  view_draft: SCOPES.read,
  get_import_status: SCOPES.read,
  get_report_status: SCOPES.read,
  list_recent_events: SCOPES.read,
  search_sales_policy: SCOPES.read,
  find_products: SCOPES.read,
  // Step 20: the company's plan and usage
  get_my_plan: SCOPES.read,
  // The invited person's own invitations (addressed to their email)
  list_my_invitations: SCOPES.read,

  // Writing, any member
  create_order: SCOPES.write,
  add_to_draft: SCOPES.write,
  submit_draft: SCOPES.write,
  clear_draft: SCOPES.write,
  start_sales_report: SCOPES.write,
  generate_sales_report: SCOPES.write,
  cancel_sales_report: SCOPES.write,
  // Joining or declining another company: the person's own choice, any role
  accept_invitation: SCOPES.write,
  decline_invitation: SCOPES.write,

  // Admin tools (the admin role is checked inside each one as well)
  list_company_members: SCOPES.admin,
  update_company_settings: SCOPES.admin,
  update_company_playbook: SCOPES.admin,
  invite_member: SCOPES.admin,
  remove_member: SCOPES.admin,
  bulk_import_orders: SCOPES.admin,
  approve_report: SCOPES.admin,
  add_policy_document: SCOPES.admin,
  // Step 20: starting a Stripe Checkout for the company (owners and admins)
  upgrade_plan: SCOPES.admin,
};

// The methods registered by hand with setRequestHandler (Tasks, step 14, and
// Events, step 15). The SDK's per-tool scope check only covers tools,
// resources and prompts, so index.ts checks these itself, before the request
// reaches the MCP handler (methodScopeChallenge below).
export const METHOD_SCOPES: Record<string, StockroomScope> = {
  "tasks/get": SCOPES.read,
  "tasks/update": SCOPES.write,
  "tasks/cancel": SCOPES.write,
  "events/list": SCOPES.read,
  "events/poll": SCOPES.read,
  "events/subscribe": SCOPES.write,
  "events/unsubscribe": SCOPES.write,
};

// Every request to /mcp needs at least this one (checked at the door in
// index.ts), so a token without any Stockroom scope can't even list the tools.
export const BASELINE_SCOPE = SCOPES.read;

// Wraps server.registerTool and server.registerResource once, in createServer,
// before anything is registered: every tool gets its scope from TOOL_SCOPES
// through the SDK's requireScopes, and every resource (the widgets and the
// skill files) needs the read scope.
export function requireToolScopes(server: McpServer): void {
  const registerTool = server.registerTool.bind(server);
  // Typed loosely like limitWriteTools (src/write-limit.ts): the wrapper only
  // adds scopeChallenge to the config and passes everything else through.
  type Handler = (...args: unknown[]) => unknown;
  const wrappedTool = (name: string, config: Record<string, unknown>, handler: Handler) => {
    const scope = TOOL_SCOPES[name];
    if (!scope) {
      // Fails closed, and loudly: the server can't be built with a tool whose
      // scope nobody decided, so the whole suite fails until it's added.
      throw new Error(`Tool "${name}" has no scope in TOOL_SCOPES (src/scopes.ts). Decide its scope before registering it.`);
    }
    return registerTool(name, { ...config, scopeChallenge: requireScopes(scope) } as never, handler as never);
  };
  server.registerTool = wrappedTool as unknown as typeof server.registerTool;

  const registerResource = server.registerResource.bind(server);
  const wrappedResource = (name: string, uri: unknown, config: Record<string, unknown>, read: unknown) =>
    registerResource(name, uri as never, { ...config, scopeChallenge: requireScopes(SCOPES.read) } as never, read as never);
  server.registerResource = wrappedResource as unknown as typeof server.registerResource;
}

// The scopes a token was granted, from its `scope` claim (space-separated).
export function grantedScopes(claims: Record<string, unknown>): Set<string> {
  const scope = claims.scope;
  return new Set(typeof scope === "string" ? scope.split(" ").filter(Boolean) : []);
}

// The 403 every scope refusal returns: RFC 6750 insufficient_scope, with a
// WWW-Authenticate header naming the scopes the request needs and where the
// client can read this server's resource metadata. The same answer the SDK
// gives for a tool, so a client handles both the same way.
export function insufficientScope(required: readonly [string, ...string[]], resourceMetadataUrl: string, what: string): Response {
  return bearerAuthChallengeResponse(
    new OAuthError(OAuthErrorCode.InsufficientScope, `This connection wasn't granted ${required.join(" ")}, which ${what} needs. Connect again and allow it.`),
    { requiredScopes: [...required], resourceMetadataUrl },
  );
}

// For the hand-written Tasks and Events methods: reads the JSON-RPC method
// from a copy of the request and returns the 403 to send, or null when the
// token has the scope (or the method isn't one of them; the SDK checks tools
// and resources itself, and the baseline scope was checked at the door).
export async function methodScopeChallenge(request: Request, granted: Set<string>, resourceMetadataUrl: string): Promise<Response | null> {
  if (request.method !== "POST") return null;
  let method: unknown;
  try {
    method = ((await request.clone().json()) as { method?: unknown }).method;
  } catch {
    // Not JSON: the MCP handler answers that with a parse error.
    return null;
  }
  if (typeof method !== "string") return null;
  const scope = METHOD_SCOPES[method];
  if (!scope || granted.has(scope)) return null;
  return insufficientScope([scope], resourceMetadataUrl, method);
}
