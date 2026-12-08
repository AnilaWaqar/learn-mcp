import { describe, expect, it } from "vitest";
import { fetchClientMetadataResource } from "../src/cimd-fetch";
import type { WebhookNetwork } from "../src/webhooks";
import { randomIp, send } from "./auth";

// Step 16, prompt 3 (SECURITY.md R5): the auth server fetches a client's
// metadata document from a URL the client chose (CIMD), so that fetch must
// not be a way into private networks (SSRF). Runs with a fake network: names
// resolve to what the test says, and no request leaves the test.

function fakeNetwork(addresses: Record<string, string[]>, answer: () => Response) {
  const fetched: string[] = [];
  const net: WebhookNetwork = {
    resolve: async (host) => addresses[host] ?? ["93.184.215.14"],
    fetch: async (url) => {
      fetched.push(url);
      return answer();
    },
  };
  return { net, fetched };
}

const document = () =>
  new Response(JSON.stringify({ client_id: "https://app.example/client.json", client_name: "App", redirect_uris: ["https://app.example/cb"] }), {
    headers: { "Content-Type": "application/json", "Set-Cookie": "tracker=1", "X-Upstream": "yes" },
  });

describe("fetching a client's metadata document", () => {
  it("fetches a public https URL and passes on only the content type", async () => {
    const { net, fetched } = fakeNetwork({}, document);
    const response = await fetchClientMetadataResource("https://app.example/client.json", undefined, net);
    expect(fetched).toEqual(["https://app.example/client.json"]);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(response.headers.get("X-Upstream")).toBeNull();
    expect(((await response.json()) as { client_name: string }).client_name).toBe("App");
  });

  it.each([
    "http://app.example/client.json",
    "https://app.example:8443/client.json",
    "https://user:pass@app.example/client.json",
    "https://localhost/client.json",
    "https://127.0.0.1/client.json",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.5/client.json",
    "https://[::1]/client.json",
  ])("refuses %s without sending anything", async (url) => {
    const { net, fetched } = fakeNetwork({}, document);
    await expect(fetchClientMetadataResource(url, undefined, net)).rejects.toThrow(/refused/);
    expect(fetched).toEqual([]);
  });

  it("refuses a public name that resolves to a private address, without sending anything", async () => {
    const { net, fetched } = fakeNetwork({ "metadata.attacker.example": ["10.0.0.7"] }, document);
    await expect(fetchClientMetadataResource("https://metadata.attacker.example/client.json", undefined, net)).rejects.toThrow(/private/);
    expect(fetched).toEqual([]);
  });

  it("treats a redirect as a failure and never follows it", async () => {
    const { net, fetched } = fakeNetwork({}, () => new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/" } }));
    await expect(fetchClientMetadataResource("https://app.example/client.json", undefined, net)).rejects.toThrow(/redirect/);
    expect(fetched).toEqual(["https://app.example/client.json"]);
  });

  it("stops reading a document larger than 64 KiB", async () => {
    const { net } = fakeNetwork({}, () => new Response("x".repeat(70 * 1024)));
    await expect(fetchClientMetadataResource("https://app.example/client.json", undefined, net)).rejects.toThrow(/too large/);
  });
});

describe("Dynamic Client Registration (the deprecated fallback)", () => {
  it("lets one address register at most 5 apps a minute", async () => {
    const ip = randomIp();
    const register = () =>
      send("/api/auth/oauth2/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Flood",
          redirect_uris: ["https://client.example/callback"],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code"],
          response_types: ["code"],
        }),
        ip,
      });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await register()).status);
    expect(statuses.slice(0, 5).every((status) => status < 300)).toBe(true);
    expect(statuses[5]).toBe(429);
    // Someone else, on another address, can still register.
    expect((await send("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Other", redirect_uris: ["https://client.example/callback"], token_endpoint_auth_method: "none" }),
      ip: randomIp(),
    })).status).toBeLessThan(300);
  });
});
