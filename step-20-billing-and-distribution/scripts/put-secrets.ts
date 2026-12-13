// Copies named secrets from a git-ignored env file into the deployed Worker,
// without printing them (step 20):
//
//   node scripts/put-secrets.ts .dev.vars.step-20 production BETTER_AUTH_SECRET CONFIRM_STATE_KEY ...
//
// Each value goes to `wrangler secret put <NAME> --env <env>` on its standard
// input, so it never appears in a command line, a log or this terminal.
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";

const [file, environment, ...names] = process.argv.slice(2);
if (!file?.startsWith(".dev.vars") || !environment || names.length === 0) {
  console.error("Usage: node scripts/put-secrets.ts <.dev.vars file> <env> NAME [NAME...]");
  process.exit(1);
}
const values = new Map<string, string>();
for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
  const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
  if (match) values.set(match[1]!, match[2]!);
}
for (const name of names) {
  const value = values.get(name);
  if (!value) {
    console.error(`${name} isn't set in ${file}; nothing was sent for it.`);
    process.exitCode = 1;
    continue;
  }
  const result = spawnSync("npx", ["wrangler", "secret", "put", name, "--env", environment], { input: value, encoding: "utf8", shell: process.platform === "win32" });
  console.log(result.status === 0 ? `${name}: set.` : `${name}: FAILED (wrangler exited ${result.status}).`);
  if (result.status !== 0) process.exitCode = 1;
}
