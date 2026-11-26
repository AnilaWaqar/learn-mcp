// Tool errors the model can act on. Each message says what went wrong and
// what to do next, and none of them passes internal details to the model.

export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

export function notFound(id: string) {
  return toolError(`No note with ID ${id}. Use list_notes to find the right ID.`);
}

// Runs one tool's storage work. If KV fails (an outage, or the free plan's
// daily write limit), the real error goes to the Worker's logs, and the
// model gets a short message with a safe next step instead of a raw stack.
export async function withStorage<T>(
  tool: string,
  nextStep: string,
  work: () => Promise<T>,
): Promise<T | ReturnType<typeof toolError>> {
  try {
    return await work();
  } catch (error) {
    console.error(`${tool}: storage error`, error);
    return toolError(`The notes store couldn't complete ${tool} right now. ${nextStep}`);
  }
}
