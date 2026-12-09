// Tool errors the model can act on. Each message says what went wrong and
// what to do next, and none of them passes internal details to the model.
import { tagErrorType, type ErrorType } from "./observability";

// `type` is for the logs only (src/observability.ts): why it failed, in a
// word a dashboard can group by. The model never sees it. Most errors are a
// rule saying no ("refused"); the ones caused by a failing service say which.
export function toolError(text: string, type: ErrorType = "refused") {
  return tagErrorType({ isError: true, content: [{ type: "text" as const, text }] }, type);
}

// What we write to the Worker's logs about a failure, without any company's
// data (book lesson 19.10). A Postgres error from postgres.js carries far more
// than we want in logs: the query's parameters (company ids, emails), the
// failing row in `detail` ("Key (org_id, email)=(..., sara@...)"), and
// sometimes the bad value in its message. So for database errors we keep only
// the fields that describe WHAT failed, never WITH WHICH DATA: the error code,
// the table and the constraint.
export function safeErrorFields(error: unknown): Record<string, string> {
  if (error && typeof error === "object" && "code" in error && "severity" in error) {
    const pg = error as { code?: unknown; severity?: unknown; table_name?: unknown; constraint_name?: unknown; routine?: unknown };
    const fields: Record<string, string> = { kind: "postgres" };
    for (const key of ["code", "severity", "table_name", "constraint_name", "routine"] as const) {
      if (typeof pg[key] === "string") fields[key] = pg[key];
    }
    return fields;
  }
  // Our own errors and network failures: the type and a short message. A
  // library or network error can put a connection string, a host, a token or
  // an email in its message, so those are masked first (step 16, R11).
  if (error instanceof Error) return { kind: error.name, message: redactSecrets(error.message).slice(0, 200) };
  return { kind: typeof error };
}

// Masks what must never reach a log, wherever it appears in a message:
// connection strings and other URLs with credentials or query strings, bearer
// tokens and JWTs, webhook secrets, email addresses, and any long run of
// key-like characters (an API key, a password, a hash).
export function redactSecrets(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi, "[url]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, "Bearer [token]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)?/g, "[jwt]")
    .replace(/\bwhsec_[A-Za-z0-9+\/=]+/g, "[secret]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/[A-Za-z0-9+\/_=-]{32,}/g, "[redacted]");
}

// Runs one tool's database work. If a database fails (Neon unreachable, a
// D1 hiccup), safe details go to the Worker's logs, and the model gets a
// short message with a safe next step instead of a raw stack or SQL.
export async function withDatabase<T>(
  tool: string,
  nextStep: string,
  work: () => Promise<T>,
): Promise<T | ReturnType<typeof toolError>> {
  try {
    return await work();
  } catch (error) {
    console.error(`${tool}: database error`, safeErrorFields(error));
    return toolError(`The database couldn't complete ${tool} right now. ${nextStep}`, "database");
  }
}
