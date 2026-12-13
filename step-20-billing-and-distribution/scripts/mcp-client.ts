// The smallest MCP client the scripts need (evals.ts, smoke.ts): one request
// at a time to a deployed server, as the 2026-07-28 spec asks. There is no
// handshake: each request names the protocol version and client itself.
//
// This file runs in Node, never in the Worker.

const PROTOCOL_VERSION = "2026-07-28";

export interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown> & { properties?: Record<string, unknown>; required?: string[] };
  annotations?: { readOnlyHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
}

interface Target {
  server: string;
  token: string | null;
}

export function mcpFetch({ server, token }: Target, method: string, params: Record<string, unknown> = {}): Promise<Response> {
  return fetch(`${server}/mcp`, {
    method: "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "1.0.0" },
        },
      },
    }),
  });
}

async function request<T>(target: Target, method: string, params?: Record<string, unknown>): Promise<T> {
  const response = await mcpFetch(target, method, params);
  let text = await response.text();
  if (!response.ok) throw new Error(`${method} failed: HTTP ${response.status} ${text.slice(0, 200)}`);
  // A server may answer as an event stream: the reply is on the last data: line.
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    text = text.split("\n").findLast((line) => line.startsWith("data:"))?.slice(5) ?? "";
  }
  const reply = JSON.parse(text) as { result?: T; error?: { message: string } };
  if (!reply.result) throw new Error(`${method} failed: ${reply.error?.message ?? "no result"}`);
  return reply.result;
}

export async function listTools(target: Target): Promise<McpTool[]> {
  return (await request<{ tools: McpTool[] }>(target, "tools/list")).tools;
}

// The tool's structured result. A tool error becomes an exception that names
// the tool only: its text could hold business data.
export async function callTool(target: Target, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await request<{ isError?: boolean; structuredContent?: Record<string, unknown> }>(target, "tools/call", { name, arguments: args });
  if (result.isError || !result.structuredContent) throw new Error(`${name} returned an error`);
  return result.structuredContent;
}
