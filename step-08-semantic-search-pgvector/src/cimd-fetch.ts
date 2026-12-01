// How the auth server fetches a client's metadata document (CIMD). When Claude
// or ChatGPT connects, its client_id is an HTTPS URL, such as
// https://claude.ai/oauth/mcp-oauth-client-metadata, and we fetch that URL to
// learn the client's name and allowed redirect URIs.
//
// Fetching a URL that someone else chose is a classic way to attack a server
// (server-side request forgery, SSRF). Better Auth asks the app to supply a
// fetch that refuses private addresses, resolves DNS once and never follows
// redirects. On Workers, fetch() already runs on Cloudflare's network, which
// can't reach your private network or localhost, and Cloudflare does the DNS
// lookup. We add the rest here: HTTPS only, no redirects, a short timeout
// and a size limit.

const TIMEOUT_MS = 5_000;
const MAX_BYTES = 64 * 1024; // a metadata document is a few hundred bytes

export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "https:") {
    throw new TypeError("Client metadata must be served over HTTPS");
  }

  const response = await fetch(url, {
    ...init,
    redirect: "manual", // Better Auth treats a redirect as a failure
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  const body = await readAtMost(response, MAX_BYTES);
  return new Response(body, { status: response.status, headers: response.headers });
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
