import { InputError } from "../dataset.js";

/**
 * Mapping from model IDs to model families to enforce independent judging.
 */
export const MODEL_FAMILIES: Readonly<Record<string, string>> = {
  // Mock generators
  "mock-support-v1": "mock-gen",
  "mock-support-v2": "mock-gen",
  "mock-gen-v1": "mock-gen",

  // Mock judges
  "mock-judge-v1": "mock-judge",
  "mock-judge-v2": "mock-judge",

  // Reference external model families (for documentation / future real use)
  "gpt-4o": "openai",
  "gpt-4o-mini": "openai",
  "claude-3-5-sonnet": "anthropic",
  "claude-3-5-haiku": "anthropic",
  "gemini-2.0-flash": "google",
  "gemini-2.5-pro": "google",
};

export function getModelFamily(modelId: string | null | undefined): string | null {
  if (!modelId || typeof modelId !== "string") {
    return null;
  }
  const normalized = modelId.trim();
  if (Object.prototype.hasOwnProperty.call(MODEL_FAMILIES, normalized)) {
    return MODEL_FAMILIES[normalized];
  }
  return null;
}

/**
 * Enforces the different-family rule before any judge call runs.
 * Unknown generator models fail safe (exit 2) unless allowUnknownFamily is true.
 */
export function assertDifferentFamily(
  generatorModel: string | null | undefined,
  judgeFamily: string,
  allowUnknownFamily = false,
): string {
  const normalized = typeof generatorModel === "string" ? generatorModel.trim() : "";
  if (!normalized) {
    if (allowUnknownFamily) {
      return "unknown";
    }
    throw new InputError(
      "judge_same_family: unknown generator model (provide --generator-model or model in outputs, or pass --allow-unknown-family)",
    );
  }

  const genFamily = getModelFamily(normalized);
  if (genFamily === null) {
    if (allowUnknownFamily) {
      return "unknown";
    }
    throw new InputError(
      `judge_same_family: unknown generator model "${normalized}" (fail-safe; pass --allow-unknown-family to override)`,
    );
  }

  if (genFamily === judgeFamily) {
    throw new InputError(
      `judge_same_family: generator model "${normalized}" (family "${genFamily}") shares family with judge ("${judgeFamily}")`,
    );
  }

  return genFamily;
}
