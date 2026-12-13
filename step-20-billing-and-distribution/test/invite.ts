// Adding someone to a company the way a real person does it since step 16
// (SECURITY.md R3): an admin invites their email, and the person accepts the
// invitation themselves. Both use the two-call confirmation fallback (the
// confirmation_token) where a confirmation is asked: an admin invitation, and
// every accept.
import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import type { ConnectedUser } from "./auth";
import { readReply, sendConfirmed, toolCall, type JsonRpcResponse } from "./mcp";

let nextId = 16_900_000;

export async function callAs(user: ConnectedUser, tool: string, args: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}

const textOf = (reply: JsonRpcResponse) => JSON.stringify(reply.result?.content ?? reply.error);

// Invites `email` into the admin's company with `role`; returns the invitation id.
export async function invite(admin: ConnectedUser, email: string, role: "member" | "admin" = "member"): Promise<string> {
  const reply = await sendConfirmed((args) => callAs(admin, "invite_member", args), { email, role });
  expect(reply.result?.isError, textOf(reply)).toBeUndefined();
  return (reply.result?.structuredContent as { invitation_id: string }).invitation_id;
}

// The invited person accepts it (from whichever company they are connected to).
export async function acceptInvitation(invitee: ConnectedUser, invitationId: string): Promise<JsonRpcResponse> {
  return sendConfirmed((args) => callAs(invitee, "accept_invitation", args), { invitation_id: invitationId });
}

// Both halves: afterwards the invitee is in the admin's company with `role`.
export async function addToCompany(
  admin: ConnectedUser,
  invitee: ConnectedUser,
  email: string,
  role: "member" | "admin" = "member",
): Promise<void> {
  const accepted = await acceptInvitation(invitee, await invite(admin, email, role));
  expect(accepted.result?.isError, textOf(accepted)).toBeUndefined();
}
