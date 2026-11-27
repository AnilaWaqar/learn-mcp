// Tool errors the model can act on. Each message says what went wrong and
// what to do next, and none of them passes internal details to the model.

export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// Runs one tool's database work. If a database fails (Neon unreachable, a
// D1 hiccup), the real error goes to the Worker's logs, and the model gets a
// short message with a safe next step instead of a raw stack or SQL.
export async function withDatabase<T>(
  tool: string,
  nextStep: string,
  work: () => Promise<T>,
): Promise<T | ReturnType<typeof toolError>> {
  try {
    return await work();
  } catch (error) {
    console.error(`${tool}: database error`, error);
    return toolError(`The database couldn't complete ${tool} right now. ${nextStep}`);
  }
}
