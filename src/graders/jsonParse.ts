export type JsonParseResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: "invalid_json" };

const FENCE_RE = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n```$/;

/**
 * Parses model output as JSON after trimming whitespace and stripping at most
 * ONE surrounding markdown code fence when the entire output is a fence.
 * No other repairs (trailing commas, comments, single quotes, prose) are made.
 */
export function parseJsonOutput(raw: string): JsonParseResult {
  const trimmed = raw.trim();
  const match = FENCE_RE.exec(trimmed);
  const candidate = match ? match[1].trim() : trimmed;

  try {
    const value: unknown = JSON.parse(candidate);
    return { ok: true, value };
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
}
