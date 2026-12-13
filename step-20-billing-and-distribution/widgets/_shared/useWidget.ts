// The connection every widget makes to its host, with the standard MCP Apps
// client from @modelcontextprotocol/ext-apps. Nothing here is specific to
// Claude or ChatGPT.
//
// It:
// - connects to the host (useApp), with autoResize so the iframe's height
//   follows the content;
// - applies the host's theme, colours and fonts to the page (useHostStyles);
// - keeps the latest tool result: the data the tool returned, which the host
//   passes in when it shows the widget, and again for every new call.
//
// The widget only DISPLAYS what a tool returned, and asks for more through
// the host (app.callServerTool). It never holds a token, a company id or a
// database connection: each call goes back through /mcp with the signed-in
// user's own token and the server's tenant checks.
import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";

// The part of a tool result a widget reads: the structuredContent, and the
// text (shown when there's an error).
export interface ToolResult<T> {
  data: T | null;
  text: string;
  isError: boolean;
}

export interface Widget<T> {
  app: App | null;
  connected: boolean;
  error: Error | null;
  result: ToolResult<T> | null;
  // The arguments the model called the tool with (e.g. list_orders' filters),
  // so the widget can call it again with the same ones (the next page).
  input: Record<string, unknown>;
}

function readResult<T>(params: { structuredContent?: unknown; content?: unknown; isError?: boolean }): ToolResult<T> {
  const text = Array.isArray(params.content)
    ? params.content
        .filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n")
    : "";
  return {
    data: (params.structuredContent as T | undefined) ?? null,
    text,
    isError: params.isError === true,
  };
}

export function useWidget<T>(name: string): Widget<T> {
  const [result, setResult] = useState<ToolResult<T> | null>(null);
  const [input, setInput] = useState<Record<string, unknown>>({});
  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    // Set before connecting, so the first input and result aren't missed.
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setInput(params.arguments ?? {});
      created.ontoolresult = (params) => setResult(readResult<T>(params));
    },
  });
  useHostStyles(app, app?.getHostContext());
  return { app, connected: isConnected, error, result, input };
}

// Calls one of this server's tools from inside the widget, through the host,
// and returns its result in the same shape. The host sends it to /mcp with
// the user's own token, so the server checks the caller and company exactly
// as for a call the model makes.
export async function callTool<T>(app: App, name: string, args: Record<string, unknown>): Promise<ToolResult<T>> {
  return readResult<T>(await app.callServerTool({ name, arguments: args }));
}
