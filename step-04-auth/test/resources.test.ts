import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { createServer } from "../src/server";
import { connectUser, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply, toolCall, type JsonRpcResponse } from "./mcp";

let nextId = 1000;
let user: ConnectedUser;
beforeAll(async () => {
  user = await connectUser("Resource tester");
});

async function send(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(mcpRequest(nextId++, method, params, bearer(user.token))));
}

// resources/read repeats the URI in the Mcp-Name header, like tools/call repeats the tool name.
async function read(uri: string): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(mcpRequest(nextId++, "resources/read", { uri }, { "Mcp-Name": uri, ...bearer(user.token) })));
}

async function create(title: string, category = "ideas"): Promise<string> {
  const reply = await readReply(
    await exports.default.fetch(toolCall(nextId++, "create_note", { title, body: `Body of ${title}`, category }, user.token)),
  );
  return (reply.result?.structuredContent as { id: string }).id;
}

interface ListedResource {
  uri: string;
  name: string;
  title?: string;
  mimeType?: string;
  annotations?: { lastModified?: string };
}

describe("notes as resources", () => {
  it("offers the note://{id} template", async () => {
    const reply = await send("resources/templates/list");
    const templates = reply.result?.resourceTemplates as { uriTemplate: string; mimeType?: string }[];
    expect(templates).toHaveLength(1);
    expect(templates[0]).toMatchObject({ uriTemplate: "note://{id}", mimeType: "text/markdown" });
  });

  it("lists each note as a resource", async () => {
    const id = await create("Resource listing check");
    const reply = await send("resources/list");
    const resources = reply.result?.resources as ListedResource[];
    const listed = resources.find((resource) => resource.uri === `note://${id}`);
    expect(listed).toMatchObject({ name: id, title: "Resource listing check", mimeType: "text/markdown" });
    expect(listed?.annotations?.lastModified).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("reads a note's text as Markdown", async () => {
    const id = await create("Blog idea: MCP");
    const reply = await read(`note://${id}`);
    const contents = reply.result?.contents as { uri: string; mimeType: string; text: string }[];
    expect(contents).toHaveLength(1);
    expect(contents[0]!.uri).toBe(`note://${id}`);
    expect(contents[0]!.mimeType).toBe("text/markdown");
    expect(contents[0]!.text).toContain("# Blog idea: MCP");
    expect(contents[0]!.text).toContain("Category: ideas");
    expect(contents[0]!.text).toContain("Body of Blog idea: MCP");
  });

  it("answers -32602 for a note that doesn't exist, or a URI that isn't a note ID", async () => {
    for (const uri of ["note://note_0000000000000", "note://not-a-note-id"]) {
      const reply = await read(uri);
      expect(reply.error?.code).toBe(-32602);
      expect(reply.result).toBeUndefined();
    }
  });
});

describe("list-changed notifications", () => {
  // Serve a throwaway server with a spy as the notifier, to see exactly when
  // the tools call it.
  function spyServer() {
    const notify = vi.fn();
    // A made-up caller: this throwaway handler is called directly, with no token.
    const caller = { userId: "user_spy", orgId: "org_spy", role: "member" as const, clientId: "spy" };
    const handler = createMcpHandler(() => createServer(caller, notify));
    const call = async (tool: string, args: Record<string, unknown>) =>
      readReply(await handler(toolCall(nextId++, tool, args), env, createExecutionContext()));
    return { notify, call };
  }

  it("notifies after a create and a delete, but not after reads or a failed delete", async () => {
    const { notify, call } = spyServer();

    const created = await call("create_note", { title: "Spy note", body: "x" });
    const id = (created.result?.structuredContent as { id: string }).id;
    expect(notify).toHaveBeenCalledTimes(1);

    await call("list_notes", {});
    await call("get_note", { id });
    expect(notify).toHaveBeenCalledTimes(1);

    await call("delete_note", { id });
    expect(notify).toHaveBeenCalledTimes(2);

    // Already gone: nothing changed, so no notification.
    const again = await call("delete_note", { id });
    expect(again.result?.isError).toBe(true);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("reaches a client holding an open subscriptions/listen stream", async () => {
    // Call the Worker module directly, so the listen stream and the create
    // share one handler (one copy of the Worker), as they would on one isolate
    // in production. (Through exports.default, the test runner reads the
    // stream from a different request context, which Workers don't allow.)
    const fetchWorker = (request: Request<unknown, IncomingRequestCfProperties>) =>
      worker.fetch(request, env, createExecutionContext());

    const listenId = nextId++;
    const stream = await fetchWorker(
      mcpRequest(listenId, "subscriptions/listen", { notifications: { resourcesListChanged: true } }, bearer(user.token)),
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const messages = sseMessages(stream.body!);
    try {
      // The server must acknowledge the subscription before anything else.
      const ack = await nextMessage(messages);
      expect(ack.method).toBe("notifications/subscriptions/acknowledged");

      const created = await readReply(
        await fetchWorker(toolCall(nextId++, "create_note", { title: "Notify me", body: "x" }, user.token)),
      );
      expect(created.result?.isError).toBeUndefined();

      const changed = await nextMessage(messages);
      expect(changed.method).toBe("notifications/resources/list_changed");
      expect(changed.params?._meta?.["io.modelcontextprotocol/subscriptionId"]).toBe(listenId);
    } finally {
      // Closing the stream ends the subscription, as a real client does.
      await messages.return(undefined);
    }
  });
});

interface Notification {
  method?: string;
  params?: { _meta?: Record<string, unknown> };
}

// Yields each JSON message from an SSE stream (skipping keep-alive comments).
async function* sseMessages(body: ReadableStream<Uint8Array>): AsyncGenerator<Notification> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = event
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice("data:".length))
          .join("\n");
        if (data) yield JSON.parse(data) as Notification;
      }
    }
  } finally {
    await reader.cancel();
  }
}

// Waits for the next message, failing fast instead of hanging the test run.
async function nextMessage(messages: AsyncGenerator<Notification>): Promise<Notification> {
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error("No notification within 3 seconds")), 3000),
  );
  const next = await Promise.race([messages.next(), timeout]);
  if (next.done) throw new Error("The stream ended early");
  return next.value;
}
