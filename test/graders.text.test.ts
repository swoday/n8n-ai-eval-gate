import { describe, expect, it } from "vitest";
import { runGrader } from "../src/graders/index.js";

describe("contains, not_contains, regex, and unknown graders", () => {
  it("evaluates contains and not_contains with optional ignore_case", () => {
    const out = "Invoice #4821 Refunded";
    expect(runGrader(out, { type: "contains", value: "Invoice" }).pass).toBe(true);
    expect(runGrader(out, { type: "contains", value: "invoice" }).pass).toBe(false);
    expect(
      runGrader(out, { type: "contains", value: "invoice", ignore_case: true })
        .pass,
    ).toBe(true);

    expect(
      runGrader(out, { type: "not_contains", value: "SECRET" }).pass,
    ).toBe(true);
    expect(
      runGrader(out, {
        type: "not_contains",
        value: "refunded",
        ignore_case: true,
      }).pass,
    ).toBe(false);
  });

  it("evaluates regex and fails safely on invalid regex", () => {
    expect(
      runGrader("Error code: E502", {
        type: "regex",
        pattern: "e\\d{3}",
        flags: "i",
      }).pass,
    ).toBe(true);

    const badPattern = runGrader("hello", { type: "regex", pattern: "(" });
    expect(badPattern.pass).toBe(false);
    expect(badPattern.reason).toContain("invalid_regex");

    const badFlags = runGrader("hello", {
      type: "regex",
      pattern: "hello",
      flags: "xyz",
    });
    expect(badFlags.pass).toBe(false);
    expect(badFlags.reason).toContain("invalid_regex");
  });

  it("fails safely on unknown grader type or malformed grader spec", () => {
    const unknown = runGrader("hello", { type: "llm_judge_future" });
    expect(unknown).toEqual({
      type: "llm_judge_future",
      pass: false,
      reason: "unknown_grader_type: llm_judge_future",
    });

    const nonObject = runGrader("hello", "bad");
    expect(nonObject.pass).toBe(false);
  });
});
