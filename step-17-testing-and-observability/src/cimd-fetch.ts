// How the auth server fetches a client's metadata document (CIMD). When Claude
// or ChatGPT connects, its client_id is an HTTPS URL, such as
// https://claude.ai/oauth/mcp-oauth-client-metadata, and we fetch that URL to
// learn the client's name and allowed redirect URIs.
//
// Fetching a URL that someone else chose is a classic way to attack a server
// (server-side request forgery, SSRF). The MCP security best practices ask for
// HTTPS only, no private, loopback or link-local addresses, every redirect hop
// checked, and DNS rebinding kept in mind. Two guards (step 16, SECURITY.md R5):
//
//   1. Ours: the same checks as a webhook URL (src/webhooks.ts): https on port
//      443, no user info, a public host name, and every address that name
//      resolves to right now must be public. Redirects are refused outright,
//      never followed. Plus a 5-second timeout and a 64 KiB size limit.
//   2. Cloudflare's: a Worker's fetch runs on Cloudflare's network, which
//      can't reach a private network or localhost. That also covers the gap
//      ours can't close: a DNS answer that changes between our check and the
//      connection (rebinding).

import { checkCallbackUrl, network, type WebhookNetwork } from "./webhooks";

const TIMEOUT_MS = 5_000;
const MAX_BYTES = 64 * 1024; // a metadata document is a few hundred bytes

// Better Auth calls this with the client_id URL. The network is a parameter
// only so the tests can stand in for DNS and the internet.
export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
  net: WebhookNetwork = network,
): Promise<Response> {
  const raw = input instanceof Request ? input.url : input.toString();
  const checked = await checkCallbackUrl(raw, net);
  if (!checked.ok) {
    // The reason is about the URL's shape or address, never its content.
    throw new TypeError(`Client metadata URL refused: ${checked.reason.replace("delivery.url", "the client_id URL")}`);
  }

  const response = await net.fetch(checked.url.toString(), {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  // A redirect is a failure, not a hop to follow: the document must be served
  // at the client_id URL itself (the CIMD spec says the same).
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new TypeError("Client metadata URL refused: it redirects, and redirects aren't followed.");
  }

  const body = await readAtMost(response, MAX_BYTES);
  // Only the content type is passed on. The upstream's other headers (its
  // length, encoding or cookies) describe a body we've already read and cut.
  const headers = new Headers();
  const type = response.headers.get("Content-Type");
  if (type) headers.set("Content-Type", type);
  return new Response(body, { status: response.status, headers });
}

// Reads the body but stops at `limit` bytes, so a huge or endless response
// can't tie up the Worker.
async function readAtMost(response: Response, limit: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new TypeError("Client metadata document is too large");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
