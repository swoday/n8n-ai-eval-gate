import { describe, expect, it } from "vitest";
import { runGrader } from "../src/graders/index.js";

describe("json_schema grader", () => {
  it("validates object, required, properties, additionalProperties, enum, number bounds", () => {
    const spec = {
      type: "json_schema",
      schema: {
        type: "object",
        required: ["label", "confidence"],
        additionalProperties: false,
        properties: {
          label: { type: "string", enum: ["billing", "technical"] },
          confidence: { type: "number", minimum: 0, maximum: 1 },
        },
      },
    };

    expect(
      runGrader('{"label":"billing","confidence":0.85}', spec).pass,
    ).toBe(true);
    expect(
      runGrader('{"label":"unknown","confidence":0.85}', spec),
    ).toMatchObject({ pass: false, type: "json_schema" });
    expect(
      runGrader('{"label":"billing"}', spec),
    ).toMatchObject({ pass: false });
    expect(
      runGrader('{"label":"billing","confidence":0.85,"extra":1}', spec),
    ).toMatchObject({ pass: false });
    expect(
      runGrader('{"label":"billing","confidence":1.2}', spec),
    ).toMatchObject({ pass: false });
  });

  it("validates integer, boolean, null, string lengths, and array items/bounds", () => {
    const spec = {
      type: "json_schema",
      schema: {
        type: "object",
        required: ["count", "tags", "active", "meta"],
        properties: {
          count: { type: "integer", minimum: 1, maximum: 10 },
          tags: {
            type: "array",
            minItems: 1,
            maxItems: 3,
            items: { type: "string", minLength: 2, maxLength: 5 },
          },
          active: { type: "boolean" },
          meta: { type: ["object", "null"] },
        },
      },
    };

    expect(
      runGrader(
        '{"count":3,"tags":["ok","yes"],"active":true,"meta":null}',
        spec,
      ).pass,
    ).toBe(true);
    expect(
      runGrader(
        '{"count":3.5,"tags":["ok"],"active":true,"meta":null}',
        spec,
      ).pass,
    ).toBe(false);
    expect(
      runGrader(
        '{"count":3,"tags":[],"active":true,"meta":null}',
        spec,
      ).pass,
    ).toBe(false);
    expect(
      runGrader(
        '{"count":3,"tags":["a"],"active":true,"meta":null}',
        spec,
      ).pass,
    ).toBe(false);
    expect(
      runGrader(
        '{"count":3,"tags":["toolong"],"active":true,"meta":null}',
        spec,
      ).pass,
    ).toBe(false);
  });

  it("strips exactly one surrounding markdown code fence and refuses repairs", () => {
    const spec = {
      type: "json_schema",
      schema: {
        type: "object",
        required: ["ok"],
        properties: { ok: { type: "boolean" } },
      },
    };

    expect(runGrader("  ```json\n{\"ok\": true}\n```  ", spec).pass).toBe(true);
    expect(runGrader("```\n{\"ok\": false}\n```", spec).pass).toBe(true);

    // Prose before/after fails
    expect(
      runGrader('Here is the JSON:\n```json\n{"ok": true}\n```', spec),
    ).toMatchObject({ pass: false, reason: "invalid_json" });

    // Double fence fails
    expect(
      runGrader('```json\n{"ok": true}\n```\n```json\n{"ok": true}\n```', spec),
    ).toMatchObject({ pass: false, reason: "invalid_json" });

    // Trailing comma / single quotes / comments fail
    expect(runGrader('{"ok": true,}', spec)).toMatchObject({
      pass: false,
      reason: "invalid_json",
    });
    expect(runGrader("{'ok': true}", spec)).toMatchObject({
      pass: false,
      reason: "invalid_json",
    });
    expect(runGrader('{"ok": true /* comment */}', spec)).toMatchObject({
      pass: false,
      reason: "invalid_json",
    });
  });
});
