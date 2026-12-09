// Webhook delivery for the Events extension (step 15): checking a callback
// URL, signing a delivery (Standard Webhooks), posting it, and the
// verification handshake.
//
// A webhook makes THIS server send requests to an address a client chose.
// That is how SSRF happens (server-side request forgery): someone subscribes
// http://169.254.169.254/ or an internal host and gets the server to call it.
// So every URL is checked here, in our own code, before subscribing AND before
// every delivery, rather than trusting the platform to block internal
// addresses:
//   - https only, on the standard port, with no user name or password in it;
//   - the host must not be an IP address in a private, local, link-local,
//     shared or reserved range, nor a name like localhost;
//   - the name is resolved (DNS over HTTPS), and EVERY address it returns
//     must be public;
//   - redirects are never followed (a redirect could point inside).
// What's left: a Worker's fetch can't be pinned to the address we checked,
// so a DNS answer that changes between the check and the connection
// (rebinding) isn't fully closed. Cloudflare's outbound fetch can't reach
// private networks either, which covers that gap; the check is still ours.
//
// Payloads are signed with the subscriber's own secret, so the receiver can
// prove a delivery came from a subscription it made.

// ---------------------------------------------------------------------------
// The outbound calls, in one place, so the tests can stand in for the network.

export interface WebhookNetwork {
  fetch: (input: string, init: RequestInit) => Promise<Response>;
  // Every IPv4 and IPv6 address the name resolves to ([] if none).
  resolve: (hostname: string) => Promise<string[]>;
}

const DOH = "https://cloudflare-dns.com/dns-query";

async function dohLookup(hostname: string, type: "A" | "AAAA"): Promise<string[]> {
  const response = await fetch(`${DOH}?name=${encodeURIComponent(hostname)}&type=${type}`, {
    headers: { Accept: "application/dns-json" },
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error(`DNS lookup failed: HTTP ${response.status}`);
  const body = (await response.json()) as { Answer?: { type: number; data: string }[] };
  const wanted = type === "A" ? 1 : 28;
  return (body.Answer ?? []).filter((answer) => answer.type === wanted).map((answer) => answer.data);
}

export const network: WebhookNetwork = {
  fetch: (input, init) => fetch(input, init),
  resolve: async (hostname) => {
    const [v4, v6] = await Promise.all([dohLookup(hostname, "A"), dohLookup(hostname, "AAAA")]);
    return [...v4, ...v6];
  },
};

// ---------------------------------------------------------------------------
// Addresses

function ipv4Parts(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return null;
  const numbers = parts.map(Number);
  return numbers.every((n) => n <= 255) ? numbers : null;
}

// Not globally routable (the IANA special-purpose registries, roughly), so a
// webhook must never be sent there.
export function isPrivateIpv4(address: string): boolean {
  const p = ipv4Parts(address);
  if (!p) return false;
  const [a, b] = p as [number, number, number, number];
  return (
    a === 0 || // "this network"
    a === 10 || // private
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // shared address space (carrier NAT)
    (a === 169 && b === 254) || // link-local, including cloud metadata 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 0) || // IETF protocol assignments, TEST-NET-1 (192.0.2.0/24)
    (a === 192 && b === 168) || // private
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51) || // TEST-NET-2
    (a === 203 && b === 0) || // TEST-NET-3
    a >= 224 // multicast and reserved, broadcast
  );
}

// Expands an IPv6 address into its eight 16-bit groups, or null.
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  if (text.includes("%")) text = text.slice(0, text.indexOf("%"));
  // An IPv4 tail (::ffff:10.0.0.1) becomes two groups.
  const v4 = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const p = ipv4Parts(v4[1]!);
    if (!p) return null;
    text = text.slice(0, -v4[1]!.length) + `${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
}

export function isPrivateIpv6(address: string): boolean {
  const g = ipv6Groups(address);
  if (!g) return false;
  const [first] = g as [number];
  const allZeroBefore = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (allZeroBefore(7) && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible: judge the IPv4 part.
  if (allZeroBefore(5) && (g[5] === 0xffff || g[5] === 0)) {
    return isPrivateIpv4(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`);
  }
  return (
    (first & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (first & 0xff00) === 0xff00 || // multicast
    first === 0x0064 || // 64:ff9b::/96 NAT64 (may reach IPv4 anywhere)
    first === 0x2001 && g[1] === 0x0db8 || // documentation
    first === 0x2001 && g[1] === 0x0000 || // Teredo 2001::/32 (tunnels to an IPv4 address; step 16)
    first === 0x2002 || // 6to4 (embeds an IPv4 address)
    first === 0x0100 // discard-only
  );
}

export function isIpAddress(host: string): boolean {
  return ipv4Parts(host) !== null || ipv6Groups(host) !== null;
}

const BLOCKED_NAMES = /(^|\.)(localhost|local|internal|intranet|home\.arpa|localdomain|lan)$/i;

// ---------------------------------------------------------------------------
// Checking a callback URL

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

// The host as the checks see it: no IPv6 brackets, and no trailing dot.
// "localhost." is the same name as "localhost" to DNS, so a trailing dot must
// not get a blocked name past the checks (step 16).
export function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

// The checks that need no network: the shape of the URL and the host name.
export function checkUrlShape(raw: string): UrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "delivery.url isn't a valid URL." };
  }
  if (raw.length > 2000) return { ok: false, reason: "delivery.url is longer than 2000 characters." };
  if (url.protocol !== "https:") return { ok: false, reason: "delivery.url must use https." };
  if (url.port !== "" && url.port !== "443") return { ok: false, reason: "delivery.url must use the standard https port (443)." };
  if (url.username || url.password) return { ok: false, reason: "delivery.url must not contain a user name or password." };
  const host = hostOf(url);
  if (isIpAddress(host)) {
    if (isPrivateIpv4(host) || isPrivateIpv6(host)) {
      return { ok: false, reason: "delivery.url points at a private, local or reserved address." };
    }
    return { ok: true, url };
  }
  if (!host.includes(".") || BLOCKED_NAMES.test(host)) {
    return { ok: false, reason: "delivery.url must use a public host name." };
  }
  return { ok: true, url };
}

// The full check, run when subscribing and again before every delivery: the
// shape, then every address the name resolves to right now.
export async function checkCallbackUrl(raw: string, net: WebhookNetwork = network): Promise<UrlCheck> {
  const shape = checkUrlShape(raw);
  if (!shape.ok) return shape;
  const host = hostOf(shape.url);
  if (isIpAddress(host)) return shape;
  let addresses: string[];
  try {
    addresses = await net.resolve(host);
  } catch {
    return { ok: false, reason: "delivery.url's host name couldn't be looked up. Try again later." };
  }
  if (addresses.length === 0) return { ok: false, reason: "delivery.url's host name doesn't resolve to any address." };
  if (addresses.some((address) => isPrivateIpv4(address) || isPrivateIpv6(address))) {
    return { ok: false, reason: "delivery.url's host name resolves to a private, local or reserved address." };
  }
  return shape;
}

// ---------------------------------------------------------------------------
// Signing (Standard Webhooks)

// whsec_ followed by base64 of 24 to 64 random bytes (the spec's rule).
export function secretBytes(secret: string): Uint8Array | null {
  if (!secret.startsWith("whsec_")) return null;
  try {
    const bytes = Uint8Array.from(atob(secret.slice("whsec_".length)), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

function toBase64(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

// HMAC-SHA256(secret, webhook-id + "." + webhook-timestamp + "." + body), as
// "v1,<base64>". The receiver computes the same over the raw body.
export async function signature(secret: string, webhookId: string, timestamp: number, body: string): Promise<string> {
  const key = secretBytes(secret);
  if (!key) throw new Error("Invalid webhook secret");
  const hmac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signed = await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`));
  return `v1,${toBase64(signed)}`;
}

// A webhook-id: high-entropy, header-safe, and never derived from the eventId.
export function newWebhookId(prefix = "msg"): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `${prefix}_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// ---------------------------------------------------------------------------
// Posting

export type PostResult =
  | { ok: true; body: string }
  // retry: worth trying again later (a timeout, a 5xx). Not worth it: the
  // receiver said no for good (410, 413), or the URL is no longer allowed.
  | { ok: false; retry: boolean; category: string };

// The receiver should answer within this. A slow receiver fails this attempt;
// the queue tries again later. It never holds up a tool call, because
// delivery happens in the queue consumer.
export const DELIVERY_TIMEOUT_MS = 5000;
// The body must stay small (the spec suggests at most 256 KiB).
const MAX_RESPONSE_CHARS = 2000;

// Reads at most `max` bytes of a body and then stops (step 16). Reading the
// whole body first and cutting it afterwards let a hostile receiver stream an
// endless answer into the consumer's memory and time.
export async function readCapped(response: Response, max: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } catch {
    // A broken body reads as what arrived so far.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(Math.min(size, max));
  let at = 0;
  for (const chunk of chunks) {
    if (at >= bytes.length) break;
    const part = chunk.subarray(0, bytes.length - at);
    bytes.set(part, at);
    at += part.length;
  }
  return new TextDecoder().decode(bytes);
}

export async function postSigned(
  url: string,
  body: string,
  signing: { secret: string; subscriptionId: string; webhookId: string },
  net: WebhookNetwork = network,
): Promise<PostResult> {
  // Checked again now, not only when subscribing: the name may resolve
  // somewhere else today.
  const check = await checkCallbackUrl(url, net);
  if (!check.ok) return { ok: false, retry: false, category: "url_refused" };
  const timestamp = Math.floor(Date.now() / 1000);
  let response: Response;
  try {
    response = await net.fetch(check.url.toString(), {
      method: "POST",
      // A redirect is answered as a failure, never followed.
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "webhook-id": signing.webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await signature(signing.secret, signing.webhookId, timestamp, body),
        "X-MCP-Subscription-Id": signing.subscriptionId,
      },
      body,
    });
  } catch (error) {
    const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { ok: false, retry: true, category: timeout ? "timeout" : "connection_refused" };
  }
  // Only a small piece of the answer is read; nothing of it is ever shown to
  // a client or a model (only a category is).
  const text = await readCapped(response, MAX_RESPONSE_CHARS);
  if (response.status >= 200 && response.status < 300) return { ok: true, body: text };
  if (response.status >= 300 && response.status < 400) return { ok: false, retry: false, category: "redirect_refused" };
  if (response.status === 410 || response.status === 413) return { ok: false, retry: false, category: `http_${response.status}` };
  return { ok: false, retry: true, category: response.status >= 500 ? "http_5xx" : "http_4xx" };
}

// Before the first delivery to a URL: prove the endpoint wants our events, so
// nobody can point a subscription at someone else's server and flood it. We
// POST a signed challenge; the endpoint must echo it back.
export async function verifyEndpoint(
  url: string,
  secret: string,
  subscriptionId: string,
  net: WebhookNetwork = network,
): Promise<{ ok: true } | { ok: false; category: string }> {
  const challenge = newWebhookId("chl");
  const result = await postSigned(
    url,
    JSON.stringify({ type: "verification", challenge }),
    { secret, subscriptionId, webhookId: newWebhookId("msg_verification") },
    net,
  );
  if (!result.ok) return { ok: false, category: result.category };
  let echoed: unknown;
  try {
    echoed = (JSON.parse(result.body) as { challenge?: unknown }).challenge;
  } catch {
    echoed = undefined;
  }
  return typeof echoed === "string" && (await sameString(echoed, challenge)) ? { ok: true } : { ok: false, category: "challenge_failed" };
}

// Compares in constant time, so the answer's timing gives nothing away.
async function sameString(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(x, y);
}
