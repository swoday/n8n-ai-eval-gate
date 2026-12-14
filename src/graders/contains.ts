import type { GraderResult } from "../types.js";

export function gradeContains(
  output: string,
  spec: Record<string, unknown>,
  negate: boolean,
): GraderResult {
  const type = negate ? "not_contains" : "contains";

  if (typeof spec.value !== "string") {
    return {
      type,
      pass: false,
      reason: `invalid_spec: ${type} requires string "value"`,
    };
  }

  if (spec.ignore_case !== undefined && typeof spec.ignore_case !== "boolean") {
    return {
      type,
      pass: false,
      reason: `invalid_spec: ignore_case must be a boolean`,
    };
  }

  const ignoreCase = spec.ignore_case === true;
  const haystack = ignoreCase ? output.toLowerCase() : output;
  const needle = ignoreCase ? spec.value.toLowerCase() : spec.value;
  const found = haystack.includes(needle);

  if (!negate) {
    return found
      ? { type, pass: true, reason: "ok" }
      : { type, pass: false, reason: `substring_not_found: ${JSON.stringify(spec.value)}` };
  }

  return !found
    ? { type, pass: true, reason: "ok" }
    : { type, pass: false, reason: `forbidden_substring_found: ${JSON.stringify(spec.value)}` };
}
