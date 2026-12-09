// Decides whether an eval run is good enough to release (step 18). Pure, so
// test/eval-gate.test.ts can check it without calling the Claude API.

export interface Gate {
  choice: { atLeast: number; of: number };
  connector: { atLeast: number; of: number };
}

type Results = { outcome: string }[];

// Every reason to block the release; empty means it may go ahead.
export function gateProblems(gate: Gate, results: { choice: Results; connector: Results }): string[] {
  const problems: string[] = [];
  for (const part of ["choice", "connector"] as const) {
    const { atLeast, of } = gate[part];
    const run = results[part];
    const passed = run.filter((r) => r.outcome.startsWith("pass")).length;
    // A part that didn't run, or ran only some prompts, proves nothing. The
    // same message appears when a prompt is added without updating the gate.
    if (run.length !== of) problems.push(`${part}: ${run.length} prompts ran, but the gate expects ${of}`);
    if (passed < atLeast) problems.push(`${part}: ${passed} of ${run.length} passed, but a release needs ${atLeast}`);
  }
  return problems;
}
