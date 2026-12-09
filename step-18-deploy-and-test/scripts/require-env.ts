// Stops a CI job when a setting it needs is missing or malformed (step 18):
//
//   node scripts/require-env.ts DATABASE_URL CLOUDFLARE_API_TOKEN
//
// It names each bad one and never prints a value. A name with URL or
// CONNECTION_STRING in it must be a postgresql:// URL with a user, a password
// and a host: pasting "NAME=" along with the value is an easy mistake.
const problems = process.argv.slice(2).flatMap((name) => {
  const value = process.env[name];
  if (!value) return [`${name} is missing`];
  if (value !== value.trim()) return [`${name} has a space or a line break at an end`];
  if (!/URL|CONNECTION_STRING/.test(name)) return [];
  const url = URL.canParse(value) ? new URL(value) : null;
  const ok = url?.protocol === "postgresql:" && url.username && url.password && url.hostname;
  return ok ? [] : [`${name} is not a postgresql://user:password@host/database URL`];
});
for (const problem of problems) console.log(`::error::${problem} (GitHub: Settings > Environments, see DEPLOYMENT.md)`);
if (problems.length > 0) process.exitCode = 1;
else console.log(`All ${process.argv.length - 2} settings are present.`);
