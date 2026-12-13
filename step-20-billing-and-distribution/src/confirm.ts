import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { toolError } from "./errors";
import type { TenantContext } from "./tenant";

// Confirmations for destructive or irreversible tools (step 16).
//
// A tool that can't be undone asks the person, not the model, before it runs.
// The server is stateless, so it can't remember "I asked Sara to confirm";
// instead it hands the client a SEALED note (requestState, or a
// confirmation_token for clients without elicitation) and reads it back on
// the retry. The SDK's createRequestStateCodec seals it with HMAC-SHA256 under
// CONFIRM_STATE_KEY (a Wrangler secret), puts an expiry inside, and checks
// both in constant time. It only binds what we give it, so:
//
//   - bindingFor() below: the company, the user, the app (OAuth client) and
//     the MCP method. The codec stores an HMAC of this string, never the
//     string, and refuses the note when ANY of them differs on the retry: a
//     user from another company, another user in the same company, or the
//     same user in another app.
//   - the payload (ConfirmState): the tool's name and a SHA-256 digest of its
//     exact arguments, checked by gate() on the retry, so a confirmation for
//     "remove sara@" can't be used for "remove omar@", or for another tool.
//   - the expiry: CONFIRM_TTL_SECONDS, added by the codec.
//
// The note is signed, not encrypted: a client can read the payload. That's
// why it holds a digest of the arguments, never the arguments themselves.
// Nothing secret is ever asked for in the form either (the spec forbids
// passwords, tokens and payment details in form mode): only a word to type.

export const CONFIRM_TTL_SECONDS = 300; // five minutes to say yes
export const CONFIRM_KEY = "confirm"; // the inputRequests key of the form
const BIND_PREFIX = "stockroom-confirm/v1";

// What the codec seals as the payload.
const ConfirmState = z.strictObject({
  tool: z.string(),
  args: z.string(), // base64url SHA-256 of the canonical arguments
  // A one-time id minted with the confirmation, for a tool whose action is
  // NOT idempotent (bulk_import_orders uses it as the import_id, so the same
  // confirmation replayed inside its five minutes can't import twice).
  nonce: z.string().optional(),
});
type ConfirmState = z.infer<typeof ConfirmState>;

// EXACTLY what the binding covers. Kept as its own function so the tests and
// NOTES.md can show it. \0 can't appear in any of these ids, so two different
// tuples can never produce the same string.
export function bindingFor(tenant: Pick<TenantContext, "orgId" | "userId" | "clientId">, method: string): string {
  return [BIND_PREFIX, tenant.orgId, tenant.userId, tenant.clientId, method].join("\0");
}

// The codec for one request. A missing or short key fails closed: no server,
// so no destructive tool can run unconfirmed.
export function confirmationCodec(key: string | undefined, tenant: TenantContext): RequestStateCodec<ConfirmState> {
  if (!key || key.length < 32) {
    throw new Error(
      "CONFIRM_STATE_KEY is missing or shorter than 32 characters. " +
        "Set it with `npx wrangler secret put CONFIRM_STATE_KEY` (or in .dev.vars for wrangler dev).",
    );
  }
  return createRequestStateCodec<ConfirmState>({
    key,
    ttlSeconds: CONFIRM_TTL_SECONDS,
    bind: (ctx) => bindingFor(tenant, ctx.mcpReq.method),
  });
}

// Can THIS request's client answer a form elicitation? The spec forbids
// sending an input request the client didn't declare (per request, in _meta).
// An empty elicitation object means form mode, as the spec allows.
const declaredElicitation = z.object({
  [CLIENT_CAPABILITIES_META_KEY]: z
    .object({ elicitation: z.object({ form: z.unknown().optional(), url: z.unknown().optional() }).optional() })
    .optional(),
});
export function declaredFormElicitation(ctx: ServerContext): boolean {
  const parsed = declaredElicitation.safeParse(ctx.mcpReq.envelope ?? {});
  const elicitation = parsed.success ? parsed.data[CLIENT_CAPABILITIES_META_KEY]?.elicitation : undefined;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

// Can THIS request's client open a URL-mode elicitation (step 20: Stripe
// Checkout)? Only if it declared `url` under elicitation.
export function declaredUrlElicitation(ctx: ServerContext): boolean {
  const parsed = declaredElicitation.safeParse(ctx.mcpReq.envelope ?? {});
  const elicitation = parsed.success ? parsed.data[CLIENT_CAPABILITIES_META_KEY]?.elicitation : undefined;
  return elicitation?.url !== undefined;
}

// The same arguments always give the same digest, whatever the key order.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
export async function argsDigest(args: Record<string, unknown>): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(args))));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

// The optional argument every confirmed tool takes, for clients without
// elicitation (the two-call fallback).
export const confirmationTokenInput = z
  .string()
  .max(2048, "confirmation_token is too long; send back exactly the token you were given.")
  .optional()
  .describe(
    "Leave this out at first. Only if this tool answered with a confirmation_token and the user then said yes: " +
      "call again with exactly the same arguments plus that token.",
  );

export interface ConfirmSpec {
  tool: string;
  // The tool's arguments, WITHOUT confirmation_token, after validation.
  args: Record<string, unknown>;
  // Exactly what will happen, in plain words, with the facts that matter.
  what: string;
  // What the person must type to confirm (an email, a year, a word).
  word: string;
  // How the form names it, e.g. "the member's email address".
  wordLabel: string;
  // Mint a one-time id with the confirmation (see ConfirmState.nonce).
  wantsNonce?: boolean;
}

export type Gate = { ok: true; nonce?: string } | { ok: false; result: CallToolResult | InputRequiredResult };

const NOTHING_CHANGED = "Nothing was changed.";

// The codec's fixed reasons, in words a person (and the model) can act on.
function refusalFor(reason: string): string {
  switch (reason) {
    case "expired":
      return `This confirmation has expired (they last ${CONFIRM_TTL_SECONDS / 60} minutes). ${NOTHING_CHANGED} Call the tool again without the token to get a new one, and ask the user again.`;
    case "bind":
      return `This confirmation was given to a different user, company or app, so it can't be used here. ${NOTHING_CHANGED}`;
    default:
      return `This confirmation token isn't valid: it was changed or cut short. ${NOTHING_CHANGED} Call the tool again without the token to get a new one.`;
  }
}

export interface Confirmer {
  gate(ctx: ServerContext, spec: ConfirmSpec, token: string | undefined): Promise<Gate>;
  // Step 20: a sealed requestState for a URL-mode elicitation (upgrade_plan),
  // bound like every confirmation, with the tool, a digest of its arguments
  // and a nonce (the Checkout session ID). Same codec, same key.
  seal(ctx: ServerContext, tool: string, args: Record<string, unknown>, nonce: string): Promise<string>;
  // The retry: the payload the SDK already verified, if it belongs to this
  // tool and these arguments; null otherwise.
  sealed(ctx: ServerContext, tool: string, args: Record<string, unknown>): Promise<{ nonce?: string } | null>;
}

// One per request (server.ts), sharing the codec the server's requestState
// hook verifies with.
export function confirmer(codec: RequestStateCodec<ConfirmState>): Confirmer {
  async function sealFor(ctx: ServerContext, spec: ConfirmSpec, digest: string): Promise<string> {
    const state: ConfirmState = { tool: spec.tool, args: digest, ...(spec.wantsNonce ? { nonce: crypto.randomUUID() } : {}) };
    return codec.mint(state, ctx);
  }

  // The form: what will happen, and one field to type the word into.
  async function ask(ctx: ServerContext, spec: ConfirmSpec, digest: string, again: boolean): Promise<Gate> {
    const message =
      (again ? `What you typed didn't match, so nothing has happened yet. ` : "") +
      `${spec.what} To confirm, type ${spec.wordLabel}: ${spec.word}`;
    return {
      ok: false,
      result: inputRequired({
        inputRequests: {
          [CONFIRM_KEY]: inputRequired.elicit({
            mode: "form",
            message,
            requestedSchema: {
              type: "object",
              properties: {
                confirm_text: {
                  type: "string",
                  title: `Type ${spec.wordLabel} to confirm`,
                  description: `Type exactly: ${spec.word}`,
                  maxLength: 320,
                },
              },
              required: ["confirm_text"],
            },
          }),
        },
        requestState: await sealFor(ctx, spec, digest),
      }),
    };
  }

  // The two-call fallback: say what will happen, hand over a sealed token,
  // change nothing. The model must ask the person before sending it back.
  async function fallback(ctx: ServerContext, spec: ConfirmSpec, digest: string): Promise<Gate> {
    const token = await sealFor(ctx, spec, digest);
    const text =
      `Not done yet: this needs the user's confirmation. ${spec.what} ` +
      `Tell the user exactly that and ask them to confirm by typing ${spec.wordLabel} (${spec.word}). Only if they ` +
      `do, call ${spec.tool} again with the same arguments and confirmation_token set to: ${token} ` +
      `(it expires in ${CONFIRM_TTL_SECONDS / 60} minutes and works only for this user and these arguments).`;
    return {
      ok: false,
      result: {
        // An error to the model on purpose: the action did NOT happen, and the
        // tool's output schema describes a done action, not a pending one.
        ...toolError(text, "confirmation"),
        structuredContent: { confirmation_required: true, confirmation_token: token, expires_in_seconds: CONFIRM_TTL_SECONDS },
      },
    };
  }

  const refuse = (text: string): Gate => ({ ok: false, result: toolError(text) });

  return {
    async seal(ctx, tool, args, nonce) {
      return codec.mint({ tool, args: await argsDigest(args), nonce }, ctx);
    },
    async sealed(ctx, tool, args) {
      const raw = ctx.mcpReq.requestState<unknown>();
      if (raw === undefined) return null;
      const state = ConfirmState.safeParse(raw);
      if (!state.success || state.data.tool !== tool || state.data.args !== (await argsDigest(args))) return null;
      return { nonce: state.data.nonce };
    },
    async gate(ctx, spec, token) {
      const digest = await argsDigest(spec.args);
      const matches = (state: ConfirmState) => state.tool === spec.tool && state.args === digest;

      // 1. The fallback's second call: the token comes back as an argument,
      //    so we verify it ourselves, with the same codec and binding.
      if (token !== undefined) {
        let state: ConfirmState;
        try {
          state = ConfirmState.parse(await codec.verify(token, ctx));
        } catch (error) {
          return refuse(refusalFor(error instanceof Error ? error.message : ""));
        }
        if (!matches(state)) {
          return refuse(`This confirmation was given for a different action or different arguments. ${NOTHING_CHANGED}`);
        }
        return { ok: true, nonce: state.nonce };
      }

      // 2. An elicitation retry. The SDK has ALREADY verified requestState
      //    (MAC, expiry, binding) before this handler ran, and answered a bad
      //    one with -32602; what we get here is the decoded payload.
      const responses = ctx.mcpReq.inputResponses;
      const answered = responses !== undefined && CONFIRM_KEY in responses;
      const raw = ctx.mcpReq.requestState<unknown>();
      if (answered || raw !== undefined) {
        if (raw === undefined) {
          return refuse(`The confirmation came back without its sealed request state, so it can't be trusted. ${NOTHING_CHANGED}`);
        }
        const state = ConfirmState.safeParse(raw);
        if (!state.success || !matches(state.data)) {
          return refuse(`This confirmation was given for a different action or different arguments. ${NOTHING_CHANGED}`);
        }
        const view = inputResponse(responses, CONFIRM_KEY);
        if (view.kind !== "elicit") return ask(ctx, spec, digest, false);
        if (view.action !== "accept") {
          return refuse(`The user didn't confirm (${view.action === "decline" ? "they said no" : "they closed the form"}). ${NOTHING_CHANGED}`);
        }
        const typed = typeof view.content?.confirm_text === "string" ? view.content.confirm_text.trim() : "";
        if (typed.toLowerCase() !== spec.word.toLowerCase()) return ask(ctx, spec, digest, true);
        return { ok: true, nonce: state.data.nonce };
      }

      // 3. The first call: a form if the client can show one, else the token.
      return declaredFormElicitation(ctx) ? ask(ctx, spec, digest, false) : fallback(ctx, spec, digest);
    },
  };
}
