import { describe, expect, it } from "vitest";
import { runGrader } from "../src/graders/index.js";

describe("equals grader", () => {
  it("reads dot paths including numeric array indices", () => {
    const output =
      '```json\n{"a":{"b":[{"c":"hit"}, {"d":[1, 2]}]}}\n```';
    expect(
      runGrader(output, { type: "equals", path: "a.b.0.c", value: "hit" }).pass,
    ).toBe(true);
    expect(
      runGrader(output, { type: "equals", path: "a.b.1.d", value: [1, 2] }).pass,
    ).toBe(true);
  });

  it("is strict and type-sensitive", () => {
    const output = '{"n":1,"s":"1","b":true,"z":0,"nil":null}';
    expect(runGrader(output, { type: "equals", path: "n", value: "1" }).pass).toBe(false);
    expect(runGrader(output, { type: "equals", path: "s", value: 1 }).pass).toBe(false);
    expect(runGrader(output, { type: "equals", path: "b", value: 1 }).pass).toBe(false);
    expect(runGrader(output, { type: "equals", path: "z", value: false }).pass).toBe(false);
    expect(runGrader(output, { type: "equals", path: "nil", value: false }).pass).toBe(false);
    expect(runGrader(output, { type: "equals", path: "n", value: 1 }).pass).toBe(true);
  });

  it("compares objects ignoring key order and fails on missing paths or invalid JSON", () => {
    const output = '{"nested":{"x":1,"y":2},"arr":["a"]}';
    expect(
      runGrader(output, {
        type: "equals",
        path: "nested",
        value: { y: 2, x: 1 },
      }).pass,
    ).toBe(true);

    expect(
      runGrader(output, { type: "equals", path: "nested.missing", value: null })
        .pass,
    ).toBe(false);
    expect(
      runGrader(output, { type: "equals", path: "arr.5", value: "a" }).pass,
    ).toBe(false);
    expect(
      runGrader(output, { type: "equals", path: "arr.foo", value: "a" }).pass,
    ).toBe(false);
    expect(
      runGrader("not json", { type: "equals", path: "nested", value: {} }),
    ).toMatchObject({ pass: false, reason: "invalid_json" });
  });
});
