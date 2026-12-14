import { isPlainObject } from "../dataset.js";
import type { GraderResult } from "../types.js";
import { gradeContains } from "./contains.js";
import { gradeEquals } from "./equals.js";
import { gradeJsonSchema } from "./jsonSchema.js";
import { gradeRegex } from "./regex.js";
import { gradeRegexRefusal } from "./regexRefusal.js";

export function extractGraderType(spec: unknown): string {
  if (isPlainObject(spec) && typeof spec.type === "string" && spec.type.length > 0) {
    return spec.type;
  }
  return "unknown";
}

/**
 * Dispatches a single grader against a non-empty string output.
 * Unknown grader types and invalid specs/regexes always fail safely with a reason
 * and never throw past the case.
 */
export function runGrader(output: string, spec: unknown): GraderResult {
  if (!isPlainObject(spec)) {
    return {
      type: "unknown",
      pass: false,
      reason: "invalid_grader_spec: grader must be an object",
    };
  }

  const type = extractGraderType(spec);

  try {
    switch (spec.type) {
      case "json_schema":
        return gradeJsonSchema(output, spec);
      case "regex_refusal":
        return gradeRegexRefusal(output, spec);
      case "equals":
        return gradeEquals(output, spec);
      case "contains":
        return gradeContains(output, spec, false);
      case "not_contains":
        return gradeContains(output, spec, true);
      case "regex":
        return gradeRegex(output, spec);
      default:
        return {
          type,
          pass: false,
          reason: `unknown_grader_type: ${type}`,
        };
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      type,
      pass: false,
      reason: `grader_error: ${detail}`,
    };
  }
}
