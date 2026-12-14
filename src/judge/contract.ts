import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { InputError, isPlainObject } from "../dataset.js";
import { getModelFamily } from "./families.js";

export interface JudgeContract {
  judge_model_id: string;
  judge_family: string;
  rubric_version: string;
  prompt_hash: string;
}

export interface VerifiedJudgeContract extends JudgeContract {
  rubric_path: string;
  rubric_text: string;
}

export async function loadAndVerifyJudgeContract(
  contractPath: string,
  expectedModelId: string,
): Promise<VerifiedJudgeContract> {
  let rawContract: string;
  try {
    rawContract = await readFile(contractPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new InputError(
      `judge_contract_mismatch: cannot read contract "${contractPath}": ${msg}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContract);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new InputError(
      `judge_contract_mismatch: malformed contract JSON "${contractPath}": ${msg}`,
    );
  }

  if (!isPlainObject(parsed)) {
    throw new InputError(
      `judge_contract_mismatch: contract "${contractPath}" must be a JSON object`,
    );
  }

  const requiredFields = [
    "judge_model_id",
    "judge_family",
    "rubric_version",
    "prompt_hash",
  ] as const;

  for (const field of requiredFields) {
    const val = parsed[field];
    if (typeof val !== "string" || val.trim().length === 0) {
      throw new InputError(
        `judge_contract_mismatch: missing or empty "${field}" in "${contractPath}"`,
      );
    }
  }

  const judgeModelId = parsed.judge_model_id as string;
  const judgeFamily = parsed.judge_family as string;
  const rubricVersion = parsed.rubric_version as string;
  const promptHash = parsed.prompt_hash as string;

  if (judgeModelId !== expectedModelId) {
    throw new InputError(
      `judge_contract_mismatch: judge_model_id "${judgeModelId}" does not match active judge "${expectedModelId}"`,
    );
  }

  const resolvedFamily = getModelFamily(judgeModelId);
  if (resolvedFamily !== judgeFamily) {
    throw new InputError(
      `judge_contract_mismatch: judge_family "${judgeFamily}" does not match model "${judgeModelId}" (expected "${resolvedFamily ?? "unknown"}")`,
    );
  }

  if (!/^sha256:[0-9a-f]{64}$/.test(promptHash)) {
    throw new InputError(
      `judge_contract_mismatch: invalid prompt_hash format "${promptHash}"`,
    );
  }

  const contractDir = path.dirname(path.resolve(contractPath));
  const rubricPath = path.join(contractDir, `rubric-${rubricVersion}.md`);

  let rubricBuf: Buffer;
  try {
    rubricBuf = await readFile(rubricPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new InputError(
      `judge_contract_mismatch: cannot read rubric template "${rubricPath}": ${msg}`,
    );
  }

  const computedHash = `sha256:${createHash("sha256").update(rubricBuf).digest("hex")}`;
  if (computedHash !== promptHash) {
    throw new InputError(
      `judge_contract_mismatch: rubric prompt hash mismatch (expected ${promptHash}, got ${computedHash})`,
    );
  }

  const rubricText = rubricBuf.toString("utf8");
  if (!rubricText.includes(`rubric_version: ${rubricVersion}`)) {
    throw new InputError(
      `judge_contract_mismatch: rubric "${rubricPath}" missing header "rubric_version: ${rubricVersion}"`,
    );
  }

  return {
    judge_model_id: judgeModelId,
    judge_family: judgeFamily,
    rubric_version: rubricVersion,
    prompt_hash: promptHash,
    rubric_path: rubricPath,
    rubric_text: rubricText,
  };
}
