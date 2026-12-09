// Makes the eval user on the deployed (staging) server, once:
//
//   npm run evals:setup
//
// It registers an OAuth client, signs a new user up (which makes them a
// company of their own), and appends EVAL_EMAIL, EVAL_PASSWORD and
// EVAL_CLIENT_ID to .dev.vars (git-ignored). The password is random and never
// printed. It prints only the company id, for the next command, which copies
// the demo data into that company on the step-18-staging branch:
//
//   node --env-file=.dev.vars.step-18-staging scripts/seed.ts <company id>
//
// It refuses to run twice: delete the three EVAL_ lines first to start over.
//
// This file runs in Node, never in the Worker.
import { appendFile, readFile } from "node:fs/promises";
import { connectEvalUser, DEFAULT_SERVER, registerEvalClient } from "./eval-connect.ts";

async function main(): Promise<void> {
  const existing = await readFile(".dev.vars", "utf8").catch(() => "");
  if (/^EVAL_EMAIL=/m.test(existing)) {
    throw new Error(".dev.vars already has an eval user (EVAL_EMAIL). Delete the EVAL_ lines first to make a new one.");
  }
  const server = (process.env.EVAL_SERVER_URL ?? DEFAULT_SERVER).replace(/\/+$/, "");
  const email = `evals-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const password = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");

  const clientId = await registerEvalClient(server);
  const connection = await connectEvalUser({ server, clientId, email, password }, { signUp: true });

  const lines = [
    "",
    "# The eval user on the deployed server (npm run evals:setup, step 17). Never commit these.",
    `EVAL_EMAIL=${email}`,
    `EVAL_PASSWORD=${password}`,
    `EVAL_CLIENT_ID=${clientId}`,
    "",
  ];
  const separator = existing.endsWith("\n") || existing === "" ? "" : "\n";
  await appendFile(".dev.vars", separator + lines.join("\n"));

  console.log(`Eval user made on ${new URL(server).hostname}; EVAL_EMAIL, EVAL_PASSWORD and EVAL_CLIENT_ID are in .dev.vars.`);
  console.log(`Company id: ${connection.orgId}`);
  console.log(`Next, copy the demo data into it: node --env-file=.dev.vars.step-18-staging scripts/seed.ts ${connection.orgId}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
