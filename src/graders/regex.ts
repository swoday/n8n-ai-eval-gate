import type { GraderResult } from "../types.js";

export function gradeRegex(
  output: string,
  spec: Record<string, unknown>,
): GraderResult {
  if (typeof spec.pattern !== "string") {
    return {
      type: "regex",
      pass: false,
      reason: "invalid_spec: regex requires string pattern",
    };
  }

  if (spec.flags !== undefined && typeof spec.flags !== "string") {
    return {
      type: "regex",
      pass: false,
      reason: "invalid_spec: regex flags must be a string",
    };
  }

  let re: RegExp;
  try {
    re = new RegExp(spec.pattern, spec.flags ?? "");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      type: "regex",
      pass: false,
      reason: `invalid_regex: ${detail}`,
    };
  }

  return re.test(output)
    ? { type: "regex", pass: true, reason: "ok" }
    : { type: "regex", pass: false, reason: `regex_no_match: /${spec.pattern}/${spec.flags ?? ""}` };
}
