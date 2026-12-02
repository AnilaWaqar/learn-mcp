import { describe, expect, it } from "vitest";
import { BGE_M3, TEST_MODEL } from "../src/embed";
import { POLICY_THRESHOLD, PRODUCT_THRESHOLD, productCodes, thresholdFor } from "../src/retrieval";

// Offline checks of the search helpers in src/retrieval.ts.

describe("productCodes: the only words searched by words, not by meaning", () => {
  it("picks out codes: a digit in the word, or two parts joined by a hyphen", () => {
    expect(productCodes("Do we stock the A5 one?")).toEqual(["a5"]);
    expect(productCodes("I need a USB-C lead")).toEqual(["usb-c"]);
    expect(productCodes("anything for a 15in machine, or a 1m cable?")).toEqual(["15in", "1m"]);
  });

  it("leaves ordinary words to search by meaning", () => {
    expect(productCodes("a lamp to light my desk when I work late")).toEqual([]);
    expect(productCodes("something to keep my pens tidy")).toEqual([]);
  });

  it("keeps at most five, without repeats", () => {
    expect(productCodes("A5 a5 B1 C2 D3 E4 F6 G7")).toEqual(["a5", "b1", "c2", "d3", "e4"]);
  });
});

describe("thresholds", () => {
  it("has one per model, the bge-m3 ones set from measurements (NOTES.md, prompt 7)", () => {
    expect(thresholdFor(POLICY_THRESHOLD, BGE_M3)).toBe(0.525);
    expect(thresholdFor(PRODUCT_THRESHOLD, BGE_M3)).toBe(0.5);
    expect(thresholdFor(POLICY_THRESHOLD, TEST_MODEL)).toBe(0.3);
  });

  it("refuses a model with no threshold, rather than guessing one", () => {
    expect(() => thresholdFor(POLICY_THRESHOLD, "some-new-model")).toThrow(/No search threshold/);
  });
});
