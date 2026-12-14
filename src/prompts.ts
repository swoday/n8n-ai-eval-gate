import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { MockScenario } from "./types.js";

export interface PromptInfo {
  version: string;
  filePath: string;
  hash: string;
}

const PROMPTS_DIR = path.resolve(import.meta.dirname, "..", "prompts");
const promptCache = new Map<string, PromptInfo>();

function loadPromptFile(version: string, filename: string): PromptInfo {
  const cached = promptCache.get(filename);
  if (cached) {
    return cached;
  }
  const filePath = path.join(PROMPTS_DIR, filename);
  const bytes = readFileSync(filePath);
  const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const info: PromptInfo = { version, filePath, hash };
  promptCache.set(filename, info);
  return info;
}

/**
 * Resolves and hashes the prompt template associated with a mock provider scenario.
 */
export function getPromptForScenario(scenario: MockScenario): PromptInfo {
  if (scenario === "prompt-regression") {
    return loadPromptFile("support-classifier-v2", "support-classifier-v2.md");
  }
  return loadPromptFile("support-classifier-v1", "support-classifier-v1.md");
}
