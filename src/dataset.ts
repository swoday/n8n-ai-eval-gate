import { readFile } from "node:fs/promises";
import type {
  DatasetCase,
  JudgeCaseSpec,
  LoadedOutputs,
  OutputRecord,
} from "./types.js";

/**
 * Error raised for CLI usage or fatal dataset/file input issues (mapped to exit code 2).
 */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readTextOrThrow(filePath: string, label: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new InputError(`Cannot read ${label} file "${filePath}": ${detail}`);
  }
}

/**
 * Loads and validates a dataset JSONL file.
 * Fails with InputError if unreadable, malformed JSON, non-object line,
 * missing/non-string/empty/duplicate id, or missing/empty graders array.
 */
export async function loadCases(filePath: string): Promise<DatasetCase[]> {
  const raw = await readTextOrThrow(filePath, "cases");
  const lines = raw.split(/\r?\n/);
  const cases: DatasetCase[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") {
      continue;
    }
    const lineNo = i + 1;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new InputError(`Malformed JSON in cases file at line ${lineNo}: ${detail}`);
    }

    if (!isPlainObject(parsed)) {
      throw new InputError(`Case at line ${lineNo} must be a JSON object`);
    }

    const id = parsed.id;
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new InputError(`Case at line ${lineNo} must have a non-empty string "id"`);
    }
    if (seenIds.has(id)) {
      throw new InputError(`Duplicate case id "${id}" at line ${lineNo}`);
    }
    seenIds.add(id);

    const graders = parsed.graders;
    if (!Array.isArray(graders) || graders.length === 0) {
      throw new InputError(`Case "${id}" at line ${lineNo} must have a non-empty "graders" array`);
    }

    const datasetCase: DatasetCase = {
      id,
      input: parsed.input,
      graders,
    };
    if (
      Object.prototype.hasOwnProperty.call(parsed, "judge") &&
      parsed.judge !== undefined
    ) {
      datasetCase.judge = parsed.judge as JudgeCaseSpec;
    }

    cases.push(datasetCase);
  }

  return cases;
}

/**
 * Loads a model outputs JSONL file.
 * Missing/unreadable file throws InputError (exit 2).
 * Malformed lines (invalid JSON, non-object, missing/empty id) are NOT fatal:
 * they are skipped and counted in malformedLines.
 */
export async function loadOutputs(filePath: string): Promise<LoadedOutputs> {
  const raw = await readTextOrThrow(filePath, "outputs");
  const lines = raw.split(/\r?\n/);
  const byId = new Map<string, OutputRecord>();
  const order: string[] = [];
  let malformedLines = 0;

  for (const line of lines) {
    if (line.trim() === "") {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLines++;
      continue;
    }

    if (!isPlainObject(parsed)) {
      malformedLines++;
      continue;
    }

    const id = parsed.id;
    if (typeof id !== "string" || id.trim().length === 0) {
      malformedLines++;
      continue;
    }

    if (!byId.has(id)) {
      order.push(id);
    }

    byId.set(id, {
      id,
      hasOutput: Object.prototype.hasOwnProperty.call(parsed, "output"),
      output: parsed.output,
      model: typeof parsed.model === "string" ? parsed.model : null,
    });
  }

  return {
    byId,
    malformedLines,
    order,
  };
}
