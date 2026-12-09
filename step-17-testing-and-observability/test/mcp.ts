// Helpers for sending MCP requests in tests, shaped like a real client's.

// Since the 2026-07-28 spec there is no handshake: every request carries the
// protocol version and client details in params._meta, and repeats the
// method in the Mcp-Method header.
export const PROTOCOL_VERSION = "2026-07-28";

const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
};

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

// Typed as an incoming request, which is what a Worker's fetch() receives.
// clientCapabilities replaces the empty set the helper declares by default,
// e.g. { extensions: { "io.modelcontextprotocol/tasks": {} } } (step 14).
export function mcpRequest(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
  clientCapabilities: Record<string, unknown> = {},
): Request<unknown, IncomingRequestCfProperties> {
  return new Request<unknown, IncomingRequestCfProperties>("http://localhost/mcp", {
    method: "POST",
    headers: {
      // Real HTTP clients always send Host; the handler rejects requests without one.
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: { ...params, _meta: { ...META, "io.modelcontextprotocol/clientCapabilities": clientCapabilities } },
    }),
  });
}

// The header a signed-in client sends with every request from step 4 on.
// Without it the server answers 401.
export function bearer(token: string | undefined): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// A tools/call request for one tool, sent as the user who owns `token`.
export function toolCall(
  id: number,
  tool: string,
  args: Record<string, unknown>,
  token?: string,
): Request<unknown, IncomingRequestCfProperties> {
  return mcpRequest(id, "tools/call", { name: tool, arguments: args }, { "Mcp-Name": tool, ...bearer(token) });
}

// Read a JSON-RPC reply. The server may answer with plain JSON or a short SSE stream.
export async function readReply(response: Response): Promise<JsonRpcResponse> {
  const text = (await response.text()).trim();
  // Show the server's error body if the request is refused, not just the status.
  if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${text}`);
  if (text.startsWith("{")) return JSON.parse(text) as JsonRpcResponse;

  const dataLine = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .at(-1);
  if (!dataLine) throw new Error(`No JSON-RPC message in response: ${text}`);
  return JSON.parse(dataLine.slice("data:".length)) as JsonRpcResponse;
}

// Destructive tools ask for confirmation (step 16, src/confirm.ts). This sends
// a call the way a client WITHOUT elicitation does: the first call only
// returns a sealed confirmation_token, and the second sends it back with the
// same arguments. A call refused before it asks (forbidden, not found, nothing
// to confirm) comes back from the first call as it is.
export async function sendConfirmed(
  send: (args: Record<string, unknown>) => Promise<JsonRpcResponse>,
  args: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  const first = await send(args);
  const token = (first.result?.structuredContent as { confirmation_token?: unknown } | undefined)?.confirmation_token;
  if (typeof token !== "string") return first;
  return send({ ...args, confirmation_token: token });
}
