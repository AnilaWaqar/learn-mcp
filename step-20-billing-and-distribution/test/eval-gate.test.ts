import { describe, expect, it } from "vitest";
import gateFile from "../evals/gate.json";
import evalSet from "../evals/tool-choice.json";
import { gateProblems } from "../scripts/eval-gate";

// The release gate (step 18): a worse or incomplete eval run must block it.
const run = (passed: number, failed = 0) => [...Array(passed).fill({ outcome: "pass" }), ...Array(failed).fill({ outcome: "wrong tool" })];

describe("the eval gate", () => {
  it("expects the whole eval set", () => {
    const prompts = evalSet.prompts as { connector?: boolean }[];
    expect(gateFile.choice.of).toBe(prompts.length);
    expect(gateFile.connector.of).toBe(prompts.filter((p) => p.connector).length);
  });

  it("lets a run at the limit through, counting every kind of pass", () => {
    const choice = [...run(26, 2), { outcome: "pass (also)" }, { outcome: "pass (asked first)" }];
    expect(gateProblems(gateFile, { choice, connector: run(11) })).toEqual([]);
  });

  it.each([
    ["too few tool choices pass", run(27, 3), run(11), /choice: 27 of 30/],
    ["one connector prompt fails", run(30), run(10, 1), /connector: 10 of 11/],
    ["the API failed on every prompt", Array(30).fill({ outcome: "error" }), run(11), /choice: 0 of 30/],
    ["only some prompts ran", run(29), run(11), /29 prompts ran/],
    ["a part didn't run", run(30), [], /connector: 0 prompts ran/],
  ])("blocks when %s", (_, choice, connector, message) => {
    expect(gateProblems(gateFile, { choice, connector }).join("\n")).toMatch(message);
  });
});
