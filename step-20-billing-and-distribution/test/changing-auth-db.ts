// An env whose sign-in database (D1) runs `change` right before one of the
// membership lookups (findMembership), so a test can remove or demote someone
// at an exact moment in the middle of background work: after the work began
// and before its next consequential action. Everything else is the real env.
import { env } from "cloudflare:workers";

const MEMBERSHIP_LOOKUP = `FROM "member" m LEFT JOIN "tenants" t`;

export function envChangingMembership(
  // Called with each lookup's (userId, orgId); return true to run `change` first.
  when: (lookup: number, userId: string, orgId: string) => boolean,
  change: () => Promise<unknown>,
): Env {
  const real = env.AUTH_DB;
  let lookups = 0;
  let done = false;
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop !== "prepare") {
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.includes(MEMBERSHIP_LOOKUP)) return statement;
        const lookup = ++lookups;
        return {
          bind: (...args: unknown[]) => {
            const bound = statement.bind(...args);
            return {
              first: async <T>() => {
                if (!done && when(lookup, String(args[0]), String(args[1]))) {
                  done = true;
                  await change();
                }
                return bound.first<T>();
              },
            };
          },
        };
      };
    },
  });
  return new Proxy(env, { get: (target, prop) => (prop === "AUTH_DB" ? db : Reflect.get(target, prop)) }) as Env;
}
