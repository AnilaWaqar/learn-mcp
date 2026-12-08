// Gives the stockroom_app role (created by migration 0007) the right to log in,
// with the password in APP_ROLE_PASSWORD, then logs in as it to prove the
// password works and the role can't skip row-level security:
//   npm run db:app-role                                        (step-15-dev)
//   node --env-file=.dev.vars.step-15 scripts/app-role.ts      (step-15)
//
// It runs as the owner (DATABASE_URL). Run it again any time to change the
// password; update the Hyperdrive config afterwards.
//
// This file runs in Node (24+ runs TypeScript directly), never in the Worker.
import postgres from "postgres";

const ROLE = "stockroom_app";
// ALTER ROLE can't take a $1 parameter, so the password goes into the SQL
// text. Allowing only these characters means it can never break out of the
// quotes. (A generated base64url string always passes.)
const SAFE_PASSWORD = /^[A-Za-z0-9_-]{32,128}$/;

async function main(): Promise<void> {
  const ownerUrl = process.env.DATABASE_URL;
  const password = process.env.APP_ROLE_PASSWORD;
  if (!ownerUrl) throw new Error("DATABASE_URL (the owner's connection string) is not set.");
  if (!password || !SAFE_PASSWORD.test(password)) {
    throw new Error(
      "APP_ROLE_PASSWORD must be 32 to 128 letters, digits, - or _. Make one with:\n" +
        "  node -e \"console.log(require('crypto').randomBytes(32).toString('base64url'))\"",
    );
  }

  const owner = postgres(ownerUrl, { max: 1 });
  try {
    const [exists] = await owner`SELECT 1 AS ok FROM pg_roles WHERE rolname = ${ROLE}`;
    if (!exists) throw new Error(`Role ${ROLE} doesn't exist yet. Run npm run db:migrate first.`);
    await owner.unsafe(`ALTER ROLE ${ROLE} WITH LOGIN PASSWORD '${password}'`);
  } finally {
    await owner.end();
  }

  // Log in as the role itself, with the same host and database.
  const asApp = new URL(ownerUrl);
  asApp.username = ROLE;
  asApp.password = password;
  const app = postgres(asApp.toString(), { max: 1 });
  try {
    const [me] = await app`
      SELECT current_user AS who, r.rolbypassrls AS bypasses_rls, r.rolsuper AS superuser
      FROM pg_roles AS r WHERE r.rolname = current_user`;
    console.log(`Logged in as ${me?.who} on ${asApp.hostname.split(".")[0]}`);
    console.log(`  superuser: ${me?.superuser}, bypasses row-level security: ${me?.bypasses_rls}`);
    if (me?.superuser || me?.bypasses_rls) throw new Error(`${ROLE} must not be a superuser or bypass RLS.`);
  } finally {
    await app.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
