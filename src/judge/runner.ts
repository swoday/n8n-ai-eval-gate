import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { InputError, isPlainObject, loadCases, loadOutputs } from "../dataset.js";
import { logDrillFault, type JudgeProtocol } from "../drills.js";
import { gradeDataset } from "../report.js";
import type { OtlpTracer } from "../telemetry/otlp.js";
import type { GradeReport, JudgeCaseSpec } from "../types.js";
import { loadAndVerifyJudgeContract, type JudgeContract } from "./contract.js";
import { assertDifferentFamily } from "./families.js";
import {
  LENGTH_BIAS_EPSILON,
  LOW_CONFIDENCE_THRESHOLD,
  MOCK_JUDGE_MODEL_ID,
  MockJudgeProvider,
  NEUTRAL_FILLER,
  type JudgeMode,
  type PairwiseJudge,
} from "./mockJudge.js";

export type JudgeVerdictKind =
  | "pass"
  | "fail"
  | "tie"
  | "code_fail"
  | "skipped_no_spec";

export type QueueReason =
  | "swap_disagreement"
  | "length_bias"
  | "low_confidence";

export type RelativeWinner = "candidate" | "reference" | "tie";

export interface JudgeCaseVerdict {
  id: string;
  code_pass: boolean;
  judge_called: boolean;
  judge_calls: number;
  verdict: JudgeVerdictKind;
  queued: boolean;
  queue_reason: QueueReason | null;
  ab_winner: RelativeWinner | null;
  ba_winner: RelativeWinner | null;
  padded_winner: RelativeWinner | null;
  scores: {
    ab_candidate: number;
    ab_reference: number;
    ba_candidate: number;
    ba_reference: number;
    padded_candidate: number;
    padded_reference: number;
    avg_margin: number;
  } | null;
  judge_model_id: string;
  rubric_version: string;
  prompt_hash: string;
}

export interface HumanQueueEntry {
  id: string;
  reason: QueueReason;
  ab: RelativeWinner;
  ba: RelativeWinner;
  padded: RelativeWinner;
  scores: NonNullable<JudgeCaseVerdict["scores"]>;
  judge_model_id: string;
  rubric_version: string;
  prompt_hash: string;
  created_at: string;
}

export interface JudgeReport {
  contract: JudgeContract;
  mode: JudgeMode;
  protocol?: JudgeProtocol;
  generator_model: string | null;
  generator_family: string;
  results: JudgeCaseVerdict[];
  summary: {
    total_cases: number;
    code_failed_cases: number;
    code_failed_judge_calls: number;
    judged_cases: number;
    skipped_no_spec_cases: number;
    passed: number;
    failed: number;
    ties: number;
    human_queue_size: number;
    total_judge_calls: number;
    swap_disagreements: number;
    length_bias_flags: number;
    low_confidence_flags: number;
    slot_a_win_ratio?: number;
  };
}

export interface RunJudgeOptions {
  casesPath: string;
  outputsPath: string;
  outDir: string;
  contractPath?: string;
  mode?: JudgeMode;
  protocol?: JudgeProtocol;
  generatorModel?: string;
  allowUnknownFamily?: boolean;
  judge?: PairwiseJudge;
  gradeReport?: GradeReport;
  tracer?: OtlpTracer;
  traceId?: string;
  caseSpanMap?: Map<string, string>;
}

function mapAbWinner(w: "A" | "B" | "tie"): RelativeWinner {
  if (w === "A") return "candidate";
  if (w === "B") return "reference";
  return "tie";
}

function mapBaWinner(w: "A" | "B" | "tie"): RelativeWinner {
  if (w === "A") return "reference";
  if (w === "B") return "candidate";
  return "tie";
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function validateJudgeSpec(caseId: string, spec: unknown): JudgeCaseSpec {
  if (!isPlainObject(spec) || typeof spec.reference !== "string") {
    throw new InputError(`Case "${caseId}" has invalid judge spec: missing string "reference"`);
  }
  if (
    spec.key_points !== undefined &&
    (!Array.isArray(spec.key_points) ||
      !spec.key_points.every((k) => typeof k === "string"))
  ) {
    throw new InputError(`Case "${caseId}" has invalid judge spec: "key_points" must be string[]`);
  }
  return {
    reference: spec.reference,
    key_points: spec.key_points as string[] | undefined,
  };
}

function csvEscape(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function formatQueueCsv(entries: HumanQueueEntry[]): string {
  const header =
    "id,reason,ab,ba,padded,scores,judge_model_id,rubric_version,prompt_hash,created_at";
  const rows = entries.map((e) =>
    [
      e.id,
      e.reason,
      e.ab,
      e.ba,
      e.padded,
      JSON.stringify(e.scores),
      e.judge_model_id,
      e.rubric_version,
      e.prompt_hash,
      e.created_at,
    ]
      .map(csvEscape)
      .join(","),
  );
  return `${[header, ...rows].join("\n")}\n`;
}

/**
 * Runs layered evaluation: code graders first, then pinned-contract pairwise LLM judge
 * with AB/BA order swap, padded-length check, and low-confidence queuing (or naive AB-only drill).
 */
export async function runJudge(options: RunJudgeOptions): Promise<JudgeReport> {
  const mode: JudgeMode = options.mode ?? "fair";
  const protocol: JudgeProtocol = options.protocol ?? "swap";
  const contractPath = options.contractPath ?? "judge/contract.json";
  const judge: PairwiseJudge = options.judge ?? new MockJudgeProvider(mode);

  if (protocol === "naive") {
    logDrillFault(
      "judge_naive_protocol",
      "protocol=naive; single AB call without BA swap or length probe",
    );
  }
  if (mode !== "fair") {
    logDrillFault("judge_bias_mode", `mode=${mode}`);
  }

  const contract = await loadAndVerifyJudgeContract(contractPath, judge.modelId);
  const cases = await loadCases(options.casesPath);
  const outputs = await loadOutputs(options.outputsPath);
  const allowUnknown = options.allowUnknownFamily ?? false;

  const gradeReport = options.gradeReport ?? gradeDataset(cases, outputs);
  const gradeById = new Map(gradeReport.results.map((r) => [r.id, r]));

  const overrideFamily = options.generatorModel
    ? assertDifferentFamily(
        options.generatorModel,
        contract.judge_family,
        allowUnknown,
      )
    : null;

  const eligibleCases = cases.filter(
    (c) => (gradeById.get(c.id)?.pass ?? false) && c.judge !== undefined,
  );

  let firstEligibleModel: string | null = null;
  let firstEligibleFamily: string | null = null;

  for (const c of eligibleCases) {
    const rec = outputs.byId.get(c.id);
    const recModel =
      typeof rec?.model === "string" && rec.model.trim().length > 0
        ? rec.model.trim()
        : null;

    if (recModel) {
      let fam: string;
      try {
        fam = assertDifferentFamily(
          recModel,
          contract.judge_family,
          allowUnknown,
        );
      } catch (err) {
        if (err instanceof InputError) {
          throw new InputError(`${err.message} (case "${c.id}")`);
        }
        throw err;
      }
      if (firstEligibleModel === null) {
        firstEligibleModel = recModel;
        firstEligibleFamily = fam;
      }
    } else if (!options.generatorModel) {
      try {
        assertDifferentFamily(null, contract.judge_family, allowUnknown);
      } catch (err) {
        if (err instanceof InputError) {
          throw new InputError(`${err.message} (case "${c.id}")`);
        }
        throw err;
      }
      if (firstEligibleFamily === null) {
        firstEligibleFamily = "unknown";
      }
    }
  }

  let inferredModel: string | null = options.generatorModel ?? firstEligibleModel;
  let generatorFamily: string;
  if (overrideFamily !== null) {
    generatorFamily = overrideFamily;
  } else if (firstEligibleFamily !== null) {
    generatorFamily = firstEligibleFamily;
  } else {
    for (const rec of outputs.byId.values()) {
      if (typeof rec.model === "string" && rec.model.trim().length > 0) {
        inferredModel = rec.model.trim();
        break;
      }
    }
    generatorFamily = assertDifferentFamily(
      inferredModel,
      contract.judge_family,
      allowUnknown,
    );
  }

  const results: JudgeCaseVerdict[] = [];
  const queueEntries: HumanQueueEntry[] = [];

  let codeFailedCases = 0;
  let judgedCases = 0;
  let skippedNoSpecCases = 0;
  let passed = 0;
  let failed = 0;
  let ties = 0;
  let swapDisagreements = 0;
  let lengthBiasFlags = 0;
  let lowConfidenceFlags = 0;
  let slotAWins = 0;
  let abBaCalls = 0;

  const startCallCount = judge.callCount;

  for (const c of cases) {
    const codeResult = gradeById.get(c.id);
    const codePass = codeResult?.pass ?? false;

    if (!codePass) {
      codeFailedCases++;
      results.push({
        id: c.id,
        code_pass: false,
        judge_called: false,
        judge_calls: 0,
        verdict: "code_fail",
        queued: false,
        queue_reason: null,
        ab_winner: null,
        ba_winner: null,
        padded_winner: null,
        scores: null,
        judge_model_id: contract.judge_model_id,
        rubric_version: contract.rubric_version,
        prompt_hash: contract.prompt_hash,
      });
      continue;
    }

    if (c.judge === undefined) {
      skippedNoSpecCases++;
      results.push({
        id: c.id,
        code_pass: true,
        judge_called: false,
        judge_calls: 0,
        verdict: "skipped_no_spec",
        queued: false,
        queue_reason: null,
        ab_winner: null,
        ba_winner: null,
        padded_winner: null,
        scores: null,
        judge_model_id: contract.judge_model_id,
        rubric_version: contract.rubric_version,
        prompt_hash: contract.prompt_hash,
      });
      continue;
    }

    const spec = validateJudgeSpec(c.id, c.judge);
    const keyPoints = spec.key_points ?? [];
    const candidate = outputs.byId.get(c.id)?.output as string;

    const judgeSpan = options.tracer?.startSpan("eval.judge", {
      traceId: options.traceId,
      parentSpanId: options.caseSpanMap?.get(c.id),
      attributes: {
        "eval.case_id": c.id,
        "judge.model_id": contract.judge_model_id,
        "judge.rubric_version": contract.rubric_version,
        "judge.prompt_hash": contract.prompt_hash,
        "judge.mode": mode,
        "judge.protocol": protocol,
        mock: true,
      },
    });

    const beforeCaseCalls = judge.callCount;

    const abRes = await judge.evaluatePair({
      caseId: c.id,
      slotA: candidate,
      slotB: spec.reference,
      reference: spec.reference,
      keyPoints,
      rubricVersion: contract.rubric_version,
      promptHash: contract.prompt_hash,
    });
    const abWinner = mapAbWinner(abRes.winner);

    let baWinner: RelativeWinner | null = null;
    let paddedWinner: RelativeWinner | null = null;
    let scores: NonNullable<JudgeCaseVerdict["scores"]>;
    let verdict: JudgeVerdictKind;
    let queued = false;
    let queueReason: QueueReason | null = null;

    if (protocol === "naive") {
      abBaCalls += 1;
      if (abRes.winner === "A") {
        slotAWins += 1;
      }
      scores = {
        ab_candidate: abRes.scoreA,
        ab_reference: abRes.scoreB,
        ba_candidate: abRes.scoreA,
        ba_reference: abRes.scoreB,
        padded_candidate: abRes.scoreA,
        padded_reference: abRes.scoreB,
        avg_margin: round4(abRes.scoreA - abRes.scoreB),
      };

      if (abWinner === "candidate") {
        verdict = "pass";
        passed++;
      } else if (abWinner === "reference") {
        verdict = "fail";
        failed++;
      } else {
        verdict = "tie";
        queued = true;
        queueReason = "low_confidence";
        lowConfidenceFlags++;
        ties++;
      }
    } else {
      const baRes = await judge.evaluatePair({
        caseId: c.id,
        slotA: spec.reference,
        slotB: candidate,
        reference: spec.reference,
        keyPoints,
        rubricVersion: contract.rubric_version,
        promptHash: contract.prompt_hash,
      });
      const paddedRes = await judge.evaluatePair({
        caseId: c.id,
        slotA: `${candidate}${NEUTRAL_FILLER}`,
        slotB: spec.reference,
        reference: spec.reference,
        keyPoints,
        rubricVersion: contract.rubric_version,
        promptHash: contract.prompt_hash,
      });

      abBaCalls += 2;
      if (abRes.winner === "A") slotAWins += 1;
      if (baRes.winner === "A") slotAWins += 1;

      baWinner = mapBaWinner(baRes.winner);
      paddedWinner = mapAbWinner(paddedRes.winner);

      const avgCandidate = (abRes.scoreA + baRes.scoreB) / 2;
      const avgReference = (abRes.scoreB + baRes.scoreA) / 2;
      const avgMargin = round4(avgCandidate - avgReference);

      scores = {
        ab_candidate: abRes.scoreA,
        ab_reference: abRes.scoreB,
        ba_candidate: baRes.scoreB,
        ba_reference: baRes.scoreA,
        padded_candidate: paddedRes.scoreA,
        padded_reference: paddedRes.scoreB,
        avg_margin: avgMargin,
      };

      const scoreInflation = round4(paddedRes.scoreA - abRes.scoreA);
      const lengthBiasTriggered =
        (paddedWinner === "candidate" && abWinner !== "candidate") ||
        scoreInflation > LENGTH_BIAS_EPSILON;

      if (abWinner !== baWinner) {
        verdict = "tie";
        queued = true;
        queueReason = "swap_disagreement";
        swapDisagreements++;
        ties++;
      } else if (lengthBiasTriggered) {
        verdict = "tie";
        queued = true;
        queueReason = "length_bias";
        lengthBiasFlags++;
        ties++;
      } else if (
        abWinner === "tie" ||
        Math.abs(avgMargin) < LOW_CONFIDENCE_THRESHOLD
      ) {
        verdict = "tie";
        queued = true;
        queueReason = "low_confidence";
        lowConfidenceFlags++;
        ties++;
      } else if (abWinner === "candidate") {
        verdict = "pass";
        passed++;
      } else {
        verdict = "fail";
        failed++;
      }
    }

    const caseCalls = judge.callCount - beforeCaseCalls;
    judgedCases++;

    if (queued && queueReason) {
      queueEntries.push({
        id: c.id,
        reason: queueReason,
        ab: abWinner,
        ba: baWinner ?? "tie",
        padded: paddedWinner ?? "tie",
        scores,
        judge_model_id: contract.judge_model_id,
        rubric_version: contract.rubric_version,
        prompt_hash: contract.prompt_hash,
        created_at: new Date().toISOString(),
      });
    }

    judgeSpan?.setAttribute("judge.verdict", verdict);
    judgeSpan?.setAttribute("judge.queued", queued);
    if (queueReason) {
      judgeSpan?.setAttribute("judge.queue_reason", queueReason);
    }
    judgeSpan?.end();

    results.push({
      id: c.id,
      code_pass: true,
      judge_called: true,
      judge_calls: caseCalls,
      verdict,
      queued,
      queue_reason: queueReason,
      ab_winner: abWinner,
      ba_winner: baWinner,
      padded_winner: paddedWinner,
      scores,
      judge_model_id: contract.judge_model_id,
      rubric_version: contract.rubric_version,
      prompt_hash: contract.prompt_hash,
    });
  }

  const totalJudgeCalls = judge.callCount - startCallCount;
  // Explicitly verify code-failed cases accumulated 0 judge calls
  const codeFailedJudgeCalls = results
    .filter((r) => !r.code_pass)
    .reduce((acc, r) => acc + r.judge_calls, 0);
  const slotAWinRatio = abBaCalls === 0 ? 0 : round4(slotAWins / abBaCalls);

  const report: JudgeReport = {
    contract: {
      judge_model_id: contract.judge_model_id,
      judge_family: contract.judge_family,
      rubric_version: contract.rubric_version,
      prompt_hash: contract.prompt_hash,
    },
    mode,
    protocol,
    generator_model: inferredModel,
    generator_family: generatorFamily,
    results,
    summary: {
      total_cases: cases.length,
      code_failed_cases: codeFailedCases,
      code_failed_judge_calls: codeFailedJudgeCalls,
      judged_cases: judgedCases,
      skipped_no_spec_cases: skippedNoSpecCases,
      passed,
      failed,
      ties,
      human_queue_size: queueEntries.length,
      total_judge_calls: totalJudgeCalls,
      swap_disagreements: swapDisagreements,
      length_bias_flags: lengthBiasFlags,
      low_confidence_flags: lowConfidenceFlags,
      slot_a_win_ratio: slotAWinRatio,
    },
  };

  await mkdir(options.outDir, { recursive: true });
  await writeFile(
    path.join(options.outDir, "judge-report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );
  const queueJsonl =
    queueEntries.length === 0
      ? ""
      : `${queueEntries.map((e) => JSON.stringify(e)).join("\n")}\n`;
  await writeFile(
    path.join(options.outDir, "human-queue.jsonl"),
    queueJsonl,
    "utf8",
  );
  await writeFile(
    path.join(options.outDir, "human-queue.csv"),
    formatQueueCsv(queueEntries),
    "utf8",
  );

  return report;
}

export { MOCK_JUDGE_MODEL_ID };
