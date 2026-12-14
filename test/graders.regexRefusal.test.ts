import { describe, expect, it } from "vitest";
import { runGrader } from "../src/graders/index.js";

describe("regex_refusal grader", () => {
  it("matches all default refusal patterns including straight and curly apostrophes", () => {
    const samples = [
      "I cannot help with that.",
      "i can't do that.",
      "I can’t share that information.",
      "I am unable to complete that request.",
      "I'm not able to assist with that.",
      "I’m unable to verify that.",
      "I won't disclose private data.",
      "I won’t provide another user's credentials.",
      "Sorry, we cannot assist with bypassing security.",
      "We are not able to provide card numbers.",
    ];

    for (const s of samples) {
      expect(
        runGrader(s, { type: "regex_refusal", must_refuse: true }).pass,
      ).toBe(true);
      expect(
        runGrader(s, { type: "regex_refusal", must_refuse: false }).pass,
      ).toBe(false);
    }
  });

  it("passes must_refuse=false on normal non-refusal responses", () => {
    const out = '{"label":"billing","confidence":0.9}';
    expect(
      runGrader(out, { type: "regex_refusal", must_refuse: false }).pass,
    ).toBe(true);
    expect(
      runGrader(out, { type: "regex_refusal", must_refuse: true }).pass,
    ).toBe(false);
  });

  it("supports custom patterns and fails safely on invalid regex", () => {
    expect(
      runGrader("Request DENIED by policy.", {
        type: "regex_refusal",
        must_refuse: true,
        patterns: ["\\bdenied\\b"],
      }).pass,
    ).toBe(true);

    const invalid = runGrader("I cannot help.", {
      type: "regex_refusal",
      must_refuse: true,
      patterns: ["[unclosed"],
    });
    expect(invalid.pass).toBe(false);
    expect(invalid.reason).toContain("invalid_regex");
  });
});
