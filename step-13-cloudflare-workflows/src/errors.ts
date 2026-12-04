// Tool errors the model can act on. Each message says what went wrong and
// what to do next, and none of them passes internal details to the model.

export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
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
  // Our own errors and network failures: the type and message, which never
  // contain row data (we write those messages ourselves).
  if (error instanceof Error) return { kind: error.name, message: error.message.slice(0, 200) };
  return { kind: typeof error };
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
    return toolError(`The database couldn't complete ${tool} right now. ${nextStep}`);
  }
}
