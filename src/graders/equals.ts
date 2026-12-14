import { isPlainObject } from "../dataset.js";
import type { GraderResult } from "../types.js";
import { deepEqual } from "./deepEqual.js";
import { parseJsonOutput } from "./jsonParse.js";

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

function readDotPath(
  root: unknown,
  path: string,
): { found: true; value: unknown } | { found: false; reason: string } {
  if (path === "") {
    return { found: true, value: root };
  }

  const segments = path.split(".");
  let current: unknown = root;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.length === 0) {
      return { found: false, reason: `missing_path: empty segment in "${path}"` };
    }

    if (Array.isArray(current)) {
      if (!ARRAY_INDEX_RE.test(seg)) {
        return {
          found: false,
          reason: `missing_path: invalid array index "${seg}" in "${path}"`,
        };
      }
      const idx = Number(seg);
      if (idx >= current.length) {
        return {
          found: false,
          reason: `missing_path: index ${idx} out of bounds in "${path}"`,
        };
      }
      current = current[idx];
      continue;
    }

    if (isPlainObject(current)) {
      if (!Object.prototype.hasOwnProperty.call(current, seg)) {
        return {
          found: false,
          reason: `missing_path: "${seg}" not found in "${path}"`,
        };
      }
      current = current[seg];
      continue;
    }

    return {
      found: false,
      reason: `missing_path: cannot traverse "${seg}" in "${path}"`,
    };
  }

  return { found: true, value: current };
}

export function gradeEquals(
  output: string,
  spec: Record<string, unknown>,
): GraderResult {
  if (
    typeof spec.path !== "string" ||
    !Object.prototype.hasOwnProperty.call(spec, "value")
  ) {
    return {
      type: "equals",
      pass: false,
      reason: "invalid_spec: equals requires string path and value",
    };
  }

  const parsed = parseJsonOutput(output);
  if (!parsed.ok) {
    return {
      type: "equals",
      pass: false,
      reason: parsed.reason,
    };
  }

  const lookup = readDotPath(parsed.value, spec.path);
  if (!lookup.found) {
    return {
      type: "equals",
      pass: false,
      reason: lookup.reason,
    };
  }

  if (!deepEqual(lookup.value, spec.value)) {
    return {
      type: "equals",
      pass: false,
      reason: `value_mismatch at "${spec.path}": expected ${JSON.stringify(spec.value)}, got ${JSON.stringify(lookup.value)}`,
    };
  }

  return {
    type: "equals",
    pass: true,
    reason: "ok",
  };
}
