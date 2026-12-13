// Which embedder a Node script uses (npm run embed, npm run eval:retrieval).
//
// - EMBEDDINGS=test: the offline test embedder. No network, no account.
// - otherwise, bge-m3 on Workers AI, reached one of two ways:
//   1. through Wrangler's own login (the one `wrangler deploy` uses), via
//      getPlatformProxy, which gives Node the same AI binding the Worker has.
//      Nothing to copy or keep: this is the default.
//   2. through Cloudflare's REST API, if CLOUDFLARE_ACCOUNT_ID and
//      CLOUDFLARE_API_TOKEN are set (for CI or a machine without
//      `wrangler login`). The token needs Workers AI permission only.
//
// Call close() when done: the Wrangler proxy keeps a connection open.
//
// This file runs in Node, never in the Worker.
import { getPlatformProxy } from "wrangler";
import { restEmbedder, testEmbedder, workersAiEmbedder, type Embedder } from "../src/embed.ts";

export interface ScriptEmbedder {
  embedder: Embedder;
  // How it reaches the model, for the script's output.
  via: string;
  close(): Promise<void>;
}

export async function scriptEmbedder(): Promise<ScriptEmbedder> {
  if (process.env.EMBEDDINGS === "test") {
    return { embedder: testEmbedder, via: "offline test embedder", close: async () => {} };
  }
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (accountId && apiToken) {
    return { embedder: restEmbedder(accountId, apiToken), via: "Workers AI REST API", close: async () => {} };
  }
  try {
    const proxy = await getPlatformProxy<{ AI: Ai }>({ configPath: "wrangler.jsonc", persist: false });
    return {
      embedder: workersAiEmbedder(proxy.env.AI),
      via: "Workers AI, through your wrangler login",
      close: () => proxy.dispose(),
    };
  } catch (error) {
    throw new Error(
      "Couldn't reach Workers AI through Wrangler. Run `npx wrangler login`, or set EMBEDDINGS=test for the " +
        `offline test embedder. (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}
