import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { InputError, isPlainObject, loadCases } from "../dataset.js";
import type { JudgeContract } from "../judge/contract.js";
import type { JudgeReport, JudgeVerdictKind } from "../judge/runner.js";
import type { DatasetCase, GradeReport, RunSummary } from "../types.js";

export interface GateThresholds {
  min_pass_rate: number;
  max_pass_rate_drop: number;
  max_p95_latency_ratio: number;
  p95_latency_floor_ms: number;
  max_p95_latency_abs_ms: number;
  max_cost_ratio: number;
  max_cost_abs_usd: number;
  max_judge_ties: number;
  max_human_queue_size: number;
  max_judge_failures?: number;
}

export const DEFAULT_THRESHOLDS: GateThresholds = {
  min_pass_rate: 0.95,
  max_pass_rate_drop: 0.02,
  max_p95_latency_ratio: 2.0,
  p95_latency_floor_ms: 50,
  max_p95_latency_abs_ms: 500,
  max_cost_ratio: 1.5,
  max_cost_abs_usd: 0.01,
  max_judge_ties: 0,
  max_human_queue_size: 0,
};

export interface GateBaseline {
  schema_version: 1;
  created_at: string;
  dataset_sha256: string | null;
  prompt_hash?: string | null;
  pass_rate: number;
  total_cases: number;
  passed_cases: number;
  p95_latency_ms: number;
  p95_latency_runs_ms?: number[];
  p95_latency_median_ms?: number;
  baseline_runs?: number;
  cost_usd: number;
  judge_contract: JudgeContract | null;
  required_judge_case_ids?: string[];
  judge_ties: number;
  human_queue_size: number;
  judge_failed?: number;
  thresholds: GateThresholds;
  case_pass_map: Record<string, boolean>;
}

export interface GateCheckItem {
  name: string;
  pass: boolean;
  baseline: number | string | null;
  current: number | string;
  threshold: string;
  detail: string;
}

export interface GateReport {
  pass: boolean;
  checked_at: string;
  baseline_created_at: string;
  checks: GateCheckItem[];
  flipped_pass_to_fail: string[];
  judge_failed_ids?: string[];
  prompt_hash?: {
    baseline: string | null;
    current: string | null;
    changed: boolean;
  };
  warnings?: string[];
  summary: {
    baseline_pass_rate: number;
    current_pass_rate: number;
    baseline_p95_latency_ms: number;
    current_p95_latency_ms: number;
    baseline_cost_usd: number;
    current_cost_usd: number;
    judge_ties: number | null;
    human_queue_size: number | null;
    judge_failed?: number | null;
  };
}

async function readJsonOrThrow(filePath: string, label: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new InputError(`Cannot read ${label} file "${filePath}": ${msg}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new InputError(`Malformed JSON in ${label} file "${filePath}": ${msg}`);
  }
}

async function hashFileSha256(filePath: string, label: string): Promise<string> {
  let buf: Buffer;
  try {
    buf = await readFile(filePath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new InputError(`Cannot read ${label} file "${filePath}": ${msg}`);
  }
  return `sha256:${createHash("sha256").update(buf).digest("hex")}`;
}

const VALID_JUDGE_VERDICTS = new Set<JudgeVerdictKind>([
  "pass",
  "fail",
  "tie",
  "code_fail",
  "skipped_no_spec",
]);

function isNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function validateGradeReport(val: unknown, filePath: string): GradeReport {
  if (
    !isPlainObject(val) ||
    !Array.isArray(val.results) ||
    !isPlainObject(val.summary) ||
    typeof val.summary.pass_rate !== "number" ||
    !Number.isFinite(val.summary.pass_rate) ||
    val.summary.pass_rate < 0 ||
    val.summary.pass_rate > 1 ||
    !isNonNegInt(val.summary.total) ||
    !isNonNegInt(val.summary.passed) ||
    !isNonNegInt(val.summary.failed)
  ) {
    throw new InputError(`Invalid grade report JSON in "${filePath}"`);
  }
  const seenIds = new Set<string>();
  let actualPassed = 0;
  for (const r of val.results) {
    if (
      !isPlainObject(r) ||
      typeof r.id !== "string" ||
      r.id.trim().length === 0 ||
      typeof r.pass !== "boolean" ||
      !Array.isArray(r.graders) ||
      r.graders.length === 0
    ) {
      throw new InputError(`Invalid grade report result entry in "${filePath}"`);
    }
    for (const g of r.graders) {
      if (
        !isPlainObject(g) ||
        typeof g.type !== "string" ||
        g.type.trim().length === 0 ||
        typeof g.pass !== "boolean" ||
        typeof g.reason !== "string"
      ) {
        throw new InputError(
          `Invalid grade report grader entry for case "${r.id}" in "${filePath}"`,
        );
      }
    }
    const expectedPass = (r.graders as Array<{ pass: boolean }>).every(
      (g) => g.pass,
    );
    if (r.pass !== expectedPass) {
      throw new InputError(
        `grade_report_inconsistent: case "${r.id}" has pass=${String(r.pass)} but AND of graders is ${String(expectedPass)} in "${filePath}"`,
      );
    }
    if (seenIds.has(r.id)) {
      throw new InputError(
        `grade_report_inconsistent: duplicate case id "${r.id}" in "${filePath}"`,
      );
    }
    seenIds.add(r.id);
    if (r.pass) {
      actualPassed++;
    }
  }
  const actualTotal = val.results.length;
  const actualFailed = actualTotal - actualPassed;
  const actualPassRate = actualTotal === 0 ? 0 : actualPassed / actualTotal;
  if (
    val.summary.total !== actualTotal ||
    val.summary.passed !== actualPassed ||
    val.summary.failed !== actualFailed ||
    Math.abs(val.summary.pass_rate - actualPassRate) > 1e-6
  ) {
    throw new InputError(
      `grade_report_inconsistent: summary counts (total=${val.summary.total}, passed=${val.summary.passed}, failed=${val.summary.failed}, pass_rate=${val.summary.pass_rate}) do not match results (total=${actualTotal}, passed=${actualPassed}, failed=${actualFailed}) in "${filePath}"`,
    );
  }
  return val as unknown as GradeReport;
}

function validateRunSummary(val: unknown, filePath: string): RunSummary {
  if (
    !isPlainObject(val) ||
    !isNonNegInt(val.cases) ||
    !isNonNegInt(val.succeeded) ||
    !isNonNegInt(val.errors) ||
    val.succeeded + val.errors !== val.cases ||
    typeof val.cost_usd !== "number" ||
    !Number.isFinite(val.cost_usd) ||
    val.cost_usd < 0 ||
    !isPlainObject(val.latency_ms) ||
    typeof val.latency_ms.p95 !== "number" ||
    !Number.isFinite(val.latency_ms.p95) ||
    val.latency_ms.p95 < 0
  ) {
    throw new InputError(`Invalid run summary JSON in "${filePath}"`);
  }
  if (
    val.max_run_cost_usd !== undefined &&
    val.max_run_cost_usd !== null &&
    (typeof val.max_run_cost_usd !== "number" ||
      !Number.isFinite(val.max_run_cost_usd) ||
      val.max_run_cost_usd < 0)
  ) {
    throw new InputError(
      `Invalid run summary JSON in "${filePath}": max_run_cost_usd must be a non-negative finite number or null`,
    );
  }
  return val as unknown as RunSummary;
}

function validateJudgeReport(val: unknown, filePath: string): JudgeReport {
  if (
    !isPlainObject(val) ||
    !isPlainObject(val.contract) ||
    typeof val.contract.judge_model_id !== "string" ||
    val.contract.judge_model_id.trim().length === 0 ||
    typeof val.contract.judge_family !== "string" ||
    val.contract.judge_family.trim().length === 0 ||
    typeof val.contract.rubric_version !== "string" ||
    val.contract.rubric_version.trim().length === 0 ||
    typeof val.contract.prompt_hash !== "string" ||
    val.contract.prompt_hash.trim().length === 0 ||
    !Array.isArray(val.results) ||
    !isPlainObject(val.summary) ||
    !isNonNegInt(val.summary.total_cases) ||
    !isNonNegInt(val.summary.code_failed_cases) ||
    !isNonNegInt(val.summary.judged_cases) ||
    !isNonNegInt(val.summary.skipped_no_spec_cases) ||
    !isNonNegInt(val.summary.passed) ||
    !isNonNegInt(val.summary.failed) ||
    !isNonNegInt(val.summary.ties) ||
    !isNonNegInt(val.summary.human_queue_size)
  ) {
    throw new InputError(`Invalid judge report JSON in "${filePath}"`);
  }

  const seenIds = new Set<string>();
  let countCodeFail = 0;
  let countSkipped = 0;
  let countPass = 0;
  let countFail = 0;
  let countTie = 0;
  let countQueued = 0;

  for (const r of val.results) {
    if (
      !isPlainObject(r) ||
      typeof r.id !== "string" ||
      r.id.trim().length === 0 ||
      typeof r.code_pass !== "boolean" ||
      typeof r.judge_called !== "boolean" ||
      !isNonNegInt(r.judge_calls) ||
      typeof r.verdict !== "string" ||
      !VALID_JUDGE_VERDICTS.has(r.verdict as JudgeVerdictKind) ||
      typeof r.queued !== "boolean"
    ) {
      throw new InputError(`Invalid judge report result entry in "${filePath}"`);
    }
    if (seenIds.has(r.id)) {
      throw new InputError(
        `judge_report_inconsistent: duplicate case id "${r.id}" in "${filePath}"`,
      );
    }
    seenIds.add(r.id);

    const verdict = r.verdict as JudgeVerdictKind;
    const verdictValid =
      verdict === "code_fail"
        ? r.code_pass === false &&
          r.judge_called === false &&
          r.judge_calls === 0 &&
          r.queued === false
        : verdict === "skipped_no_spec"
          ? r.code_pass === true &&
            r.judge_called === false &&
            r.judge_calls === 0 &&
            r.queued === false
          : r.code_pass === true && r.judge_called === true && r.judge_calls >= 1;
    if (!verdictValid) {
      throw new InputError(
        `judge_report_inconsistent: case "${r.id}" has contradictory verdict="${verdict}", code_pass=${String(r.code_pass)}, judge_called=${String(r.judge_called)}, judge_calls=${String(r.judge_calls)}, queued=${String(r.queued)} in "${filePath}"`,
      );
    }

    switch (verdict) {
      case "code_fail":
        countCodeFail++;
        break;
      case "skipped_no_spec":
        countSkipped++;
        break;
      case "pass":
        countPass++;
        break;
      case "fail":
        countFail++;
        break;
      case "tie":
        countTie++;
        break;
    }
    if (r.queued) {
      countQueued++;
    }
  }

  const s = val.summary;
  const totalResults = val.results.length;
  const actualJudged = countPass + countFail + countTie;
  if (
    s.total_cases !== totalResults ||
    s.code_failed_cases !== countCodeFail ||
    s.skipped_no_spec_cases !== countSkipped ||
    s.passed !== countPass ||
    s.failed !== countFail ||
    s.ties !== countTie ||
    s.judged_cases !== actualJudged ||
    s.code_failed_cases + s.skipped_no_spec_cases + s.judged_cases !== s.total_cases ||
    s.human_queue_size !== countQueued
  ) {
    throw new InputError(
      `judge_report_inconsistent: summary counts do not match results in "${filePath}"`,
    );
  }

  return val as unknown as JudgeReport;
}

function validateBaseline(val: unknown, filePath: string): GateBaseline {
  if (!isPlainObject(val)) {
    throw new InputError(`Invalid baseline "${filePath}": must be a JSON object`);
  }
  if (
    typeof val.pass_rate !== "number" ||
    !Number.isFinite(val.pass_rate) ||
    val.pass_rate < 0 ||
    val.pass_rate > 1 ||
    !isNonNegInt(val.total_cases) ||
    !isNonNegInt(val.passed_cases) ||
    typeof val.p95_latency_ms !== "number" ||
    !Number.isFinite(val.p95_latency_ms) ||
    val.p95_latency_ms < 0 ||
    typeof val.cost_usd !== "number" ||
    !Number.isFinite(val.cost_usd) ||
    val.cost_usd < 0 ||
    !isPlainObject(val.thresholds) ||
    !isPlainObject(val.case_pass_map)
  ) {
    throw new InputError(
      `Invalid baseline "${filePath}": missing or invalid required numeric fields, thresholds, or case_pass_map`,
    );
  }

  const th = val.thresholds;
  const thresholdKeys: (keyof GateThresholds)[] = [
    "min_pass_rate",
    "max_pass_rate_drop",
    "max_p95_latency_ratio",
    "p95_latency_floor_ms",
    "max_p95_latency_abs_ms",
    "max_cost_ratio",
    "max_cost_abs_usd",
    "max_judge_ties",
    "max_human_queue_size",
  ];
  for (const k of thresholdKeys) {
    if (typeof th[k] !== "number" || !Number.isFinite(th[k])) {
      throw new InputError(
        `Invalid baseline "${filePath}": threshold "${k}" must be a finite number`,
      );
    }
  }
  if (
    th.max_judge_failures !== undefined &&
    !isNonNegInt(th.max_judge_failures)
  ) {
    throw new InputError(
      `Invalid baseline "${filePath}": threshold "max_judge_failures" must be a non-negative integer`,
    );
  }

  for (const [k, v] of Object.entries(val.case_pass_map)) {
    if (k.trim().length === 0) {
      throw new InputError(
        `Invalid baseline "${filePath}": case_pass_map contains empty case id`,
      );
    }
    if (typeof v !== "boolean") {
      throw new InputError(
        `Invalid baseline "${filePath}": case_pass_map["${k}"] must be boolean`,
      );
    }
  }

  const mapEntries = Object.entries(val.case_pass_map);
  const mapTotal = mapEntries.length;
  const mapPassed = mapEntries.filter(([, v]) => v === true).length;
  const expectedPassRate = mapTotal === 0 ? 0 : mapPassed / mapTotal;
  if (val.total_cases !== mapTotal) {
    throw new InputError(
      `baseline_inconsistent: "${filePath}" total_cases (${val.total_cases}) does not match case_pass_map length (${mapTotal})`,
    );
  }
  if (val.passed_cases !== mapPassed) {
    throw new InputError(
      `baseline_inconsistent: "${filePath}" passed_cases (${val.passed_cases}) does not match case_pass_map passed count (${mapPassed})`,
    );
  }
  if (Math.abs(val.pass_rate - expectedPassRate) > 1e-6) {
    throw new InputError(
      `baseline_inconsistent: "${filePath}" pass_rate (${val.pass_rate}) does not match case_pass_map pass rate (${expectedPassRate}, ${mapPassed}/${mapTotal})`,
    );
  }

  if (val.judge_contract !== null) {
    if (
      !isPlainObject(val.judge_contract) ||
      typeof val.judge_contract.judge_model_id !== "string" ||
      val.judge_contract.judge_model_id.trim().length === 0 ||
      typeof val.judge_contract.judge_family !== "string" ||
      val.judge_contract.judge_family.trim().length === 0 ||
      typeof val.judge_contract.rubric_version !== "string" ||
      val.judge_contract.rubric_version.trim().length === 0 ||
      typeof val.judge_contract.prompt_hash !== "string" ||
      val.judge_contract.prompt_hash.trim().length === 0
    ) {
      throw new InputError(
        `Invalid baseline "${filePath}": judge_contract must be null or a valid contract object`,
      );
    }
  }

  if (val.required_judge_case_ids !== undefined) {
    if (!Array.isArray(val.required_judge_case_ids)) {
      throw new InputError(
        `Invalid baseline "${filePath}": required_judge_case_ids must be an array of case IDs`,
      );
    }
    const seenRequired = new Set<string>();
    for (const id of val.required_judge_case_ids) {
      if (typeof id !== "string" || id.trim().length === 0) {
        throw new InputError(
          `Invalid baseline "${filePath}": required_judge_case_ids entries must be non-empty strings`,
        );
      }
      if (seenRequired.has(id)) {
        throw new InputError(
          `Invalid baseline "${filePath}": duplicate id "${id}" in required_judge_case_ids`,
        );
      }
      if (!Object.prototype.hasOwnProperty.call(val.case_pass_map, id)) {
        throw new InputError(
          `Invalid baseline "${filePath}": required_judge_case_ids entry "${id}" is not in case_pass_map`,
        );
      }
      seenRequired.add(id);
    }
    if (val.judge_contract === null && val.required_judge_case_ids.length > 0) {
      throw new InputError(
        `Invalid baseline "${filePath}": required_judge_case_ids requires non-null judge_contract`,
      );
    }
    if (val.judge_contract !== null && val.required_judge_case_ids.length === 0) {
      throw new InputError(
        `Invalid baseline "${filePath}": required_judge_case_ids must be non-empty when judge_contract is set`,
      );
    }
  }

  if (val.p95_latency_runs_ms !== undefined) {
    if (
      !Array.isArray(val.p95_latency_runs_ms) ||
      val.p95_latency_runs_ms.some(
        (n) => typeof n !== "number" || !Number.isFinite(n),
      )
    ) {
      throw new InputError(
        `Invalid baseline "${filePath}": p95_latency_runs_ms must be an array of finite numbers`,
      );
    }
  }

  if (val.p95_latency_median_ms !== undefined) {
    if (
      typeof val.p95_latency_median_ms !== "number" ||
      !Number.isFinite(val.p95_latency_median_ms)
    ) {
      throw new InputError(
        `Invalid baseline "${filePath}": p95_latency_median_ms must be a finite number`,
      );
    }
  }

  if (val.baseline_runs !== undefined) {
    if (
      typeof val.baseline_runs !== "number" ||
      !Number.isInteger(val.baseline_runs) ||
      val.baseline_runs < 1
    ) {
      throw new InputError(
        `Invalid baseline "${filePath}": baseline_runs must be a positive integer`,
      );
    }
  }

  return val as unknown as GateBaseline;
}

function computeMedian(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 100) / 100;
}

function normalizeOptionalHash(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validateCaseCoverage(
  expectedIds: readonly string[],
  actualIds: readonly string[],
  label: string,
): void {
  const expectedSet = new Set(expectedIds);
  const actualSet = new Set(actualIds);
  const missing = expectedIds.filter((id) => !actualSet.has(id));
  const extra = actualIds.filter((id) => !expectedSet.has(id));
  if (missing.length > 0 || extra.length > 0) {
    throw new InputError(
      `case_coverage_mismatch (${label}): missing=[${missing.join(", ")}] extra=[${extra.join(", ")}]`,
    );
  }
}

function validateRunAgainstGrade(
  runSummary: RunSummary,
  gradeReport: GradeReport,
  runPath: string,
): void {
  if (runSummary.cases !== gradeReport.results.length) {
    throw new InputError(
      `run_case_count_mismatch: run "${runPath}" has cases=${runSummary.cases}, grade report has ${gradeReport.results.length}`,
    );
  }
  if (runSummary.circuit_opened === true && runSummary.errors === 0) {
    throw new InputError(
      `run_grade_inconsistent: run "${runPath}" has circuit_opened=true with errors=0`,
    );
  }
  if (
    gradeReport.summary.passed > runSummary.succeeded ||
    gradeReport.summary.failed < runSummary.errors
  ) {
    throw new InputError(
      `run_grade_inconsistent: run "${runPath}" reported errors=${runSummary.errors} (succeeded=${runSummary.succeeded}/${runSummary.cases}) which contradicts grade report (passed=${gradeReport.summary.passed}, failed=${gradeReport.summary.failed})`,
    );
  }
}

function validateJudgeAgainstGradeAndCases(
  judgeReport: JudgeReport,
  gradeReport: GradeReport,
  loadedCases?: readonly DatasetCase[],
  requiredJudgeCaseIds?: readonly string[],
): void {
  const gradeIds = gradeReport.results.map((r) => r.id);
  const judgeIds = judgeReport.results.map((r) => r.id);
  validateCaseCoverage(gradeIds, judgeIds, "judge vs grade");

  const gradeById = new Map(gradeReport.results.map((r) => [r.id, r.pass]));
  const judgeById = new Map(judgeReport.results.map((r) => [r.id, r]));
  for (const jr of judgeReport.results) {
    const gradePass = gradeById.get(jr.id);
    if (gradePass === false) {
      if (jr.code_pass !== false || jr.verdict !== "code_fail") {
        throw new InputError(
          `judge_report_inconsistent: case "${jr.id}" failed code grading but judge report has code_pass=${String(jr.code_pass)}, verdict="${jr.verdict}"`,
        );
      }
    } else if (gradePass === true) {
      if (jr.code_pass !== true || jr.verdict === "code_fail") {
        throw new InputError(
          `judge_report_inconsistent: case "${jr.id}" passed code grading but judge report has code_pass=${String(jr.code_pass)}, verdict="${jr.verdict}"`,
        );
      }
    }
  }

  if (requiredJudgeCaseIds && loadedCases) {
    const casesJudgeIds = loadedCases
      .filter((c) => c.judge !== undefined)
      .map((c) => c.id);
    validateCaseCoverage(
      requiredJudgeCaseIds,
      casesJudgeIds,
      "cases judge specs vs baseline required_judge_case_ids",
    );
  }

  const requiredIds = new Set<string>(requiredJudgeCaseIds ?? []);
  if (loadedCases) {
    for (const c of loadedCases) {
      if (c.judge !== undefined) {
        requiredIds.add(c.id);
      }
    }
  }

  for (const id of requiredIds) {
    const gradePass = gradeById.get(id);
    const jr = judgeById.get(id);
    if (!jr) {
      throw new InputError(
        `judge_report_inconsistent: required judge case "${id}" is missing from judge report`,
      );
    }
    if (gradePass === true) {
      if (
        (jr.verdict !== "pass" && jr.verdict !== "fail" && jr.verdict !== "tie") ||
        !jr.judge_called ||
        jr.judge_calls < 1
      ) {
        throw new InputError(
          `judge_report_inconsistent: required judge case "${id}" passed code grading but was not judged (verdict="${jr.verdict}", judge_called=${String(jr.judge_called)})`,
        );
      }
    }
  }
}

export async function buildBaseline(options: {
  reportPath: string;
  runPath?: string;
  runPaths?: string[];
  repeatRunsMode?: boolean;
  judgePath?: string;
  casesPath?: string;
  outPath: string;
}): Promise<GateBaseline> {
  const resolvedRunPaths =
    options.runPaths && options.runPaths.length > 0
      ? options.runPaths
      : options.runPath
        ? [options.runPath]
        : [];
  if (resolvedRunPaths.length === 0) {
    throw new InputError("At least one --run or --repeat-runs path is required");
  }

  const gradeReport = validateGradeReport(
    await readJsonOrThrow(options.reportPath, "grade report"),
    options.reportPath,
  );
  if (
    gradeReport.summary.total === 0 ||
    gradeReport.summary.failed > 0 ||
    gradeReport.summary.passed !== gradeReport.summary.total ||
    gradeReport.summary.pass_rate < 1
  ) {
    throw new InputError(
      `baseline_grade_failed: grade report "${options.reportPath}" has passed=${gradeReport.summary.passed}/${gradeReport.summary.total}, failed=${gradeReport.summary.failed}, pass_rate=${gradeReport.summary.pass_rate}; refusing to write baseline`,
    );
  }
  const runs: RunSummary[] = [];
  for (const rp of resolvedRunPaths) {
    runs.push(
      validateRunSummary(await readJsonOrThrow(rp, "run summary"), rp),
    );
  }
  const judgeReport = options.judgePath
    ? validateJudgeReport(
        await readJsonOrThrow(options.judgePath, "judge report"),
        options.judgePath,
      )
    : null;

  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    const rp = resolvedRunPaths[i];
    if (r.errors > 0 || r.succeeded !== r.cases) {
      throw new InputError(
        `baseline_run_has_errors: run "${rp}" has errors=${r.errors}, succeeded=${r.succeeded}/${r.cases}`,
      );
    }
    validateRunAgainstGrade(r, gradeReport, rp);
    if (r.circuit_opened) {
      throw new InputError(
        `baseline_run_has_errors: run "${rp}" tripped circuit breaker`,
      );
    }
    if (
      r.budget_exceeded === true ||
      (typeof r.max_run_cost_usd === "number" && r.cost_usd > r.max_run_cost_usd)
    ) {
      throw new InputError(
        `baseline_run_has_errors: run "${rp}" exceeded cost budget (cost=${r.cost_usd}, max=${String(r.max_run_cost_usd)})`,
      );
    }
  }

  const promptHashes = new Set(runs.map((r) => normalizeOptionalHash(r.prompt_hash)));
  if (promptHashes.size > 1) {
    throw new InputError(
      `Inconsistent prompt_hash across repeat runs: ${Array.from(promptHashes).map((h) => h ?? "null").join(", ")}`,
    );
  }

  const datasetHashes = new Set(runs.map((r) => normalizeOptionalHash(r.dataset_sha256)));
  if (datasetHashes.size > 1) {
    throw new InputError(
      `Inconsistent dataset_sha256 across repeat runs: ${Array.from(datasetHashes).map((h) => h ?? "null").join(", ")}`,
    );
  }

  const runDatasetSha = Array.from(datasetHashes)[0] ?? null;
  let loadedCases: DatasetCase[] | undefined;
  let datasetSha256: string | null = runDatasetSha;
  if (options.casesPath) {
    const casesFileSha = await hashFileSha256(options.casesPath, "cases");
    if (runDatasetSha !== null && runDatasetSha !== casesFileSha) {
      throw new InputError(
        `dataset_sha256_mismatch: run has ${runDatasetSha}, --cases "${options.casesPath}" has ${casesFileSha}`,
      );
    }
    datasetSha256 = casesFileSha;
    loadedCases = await loadCases(options.casesPath);
    validateCaseCoverage(
      loadedCases.map((c) => c.id),
      gradeReport.results.map((r) => r.id),
      "grade vs cases",
    );
  }

  let requiredJudgeCaseIds: string[] | undefined;
  if (judgeReport) {
    validateJudgeAgainstGradeAndCases(judgeReport, gradeReport, loadedCases);
    if (
      judgeReport.summary.failed > 0 ||
      judgeReport.summary.ties > 0 ||
      judgeReport.summary.human_queue_size > 0 ||
      judgeReport.summary.code_failed_cases > 0 ||
      judgeReport.results.some(
        (r) =>
          r.verdict === "fail" ||
          r.verdict === "tie" ||
          r.verdict === "code_fail" ||
          r.queued,
      )
    ) {
      throw new InputError(
        `baseline_judge_failed: judge report "${options.judgePath}" is not clean (failed=${judgeReport.summary.failed}, ties=${judgeReport.summary.ties}, human_queue_size=${judgeReport.summary.human_queue_size}, code_failed=${judgeReport.summary.code_failed_cases}); refusing to write baseline`,
      );
    }
    requiredJudgeCaseIds = loadedCases
      ? loadedCases.filter((c) => c.judge !== undefined).map((c) => c.id)
      : judgeReport.results
          .filter(
            (r) => r.verdict !== "skipped_no_spec" && r.verdict !== "code_fail",
          )
          .map((r) => r.id);
    if (requiredJudgeCaseIds.length === 0) {
      throw new InputError(
        `baseline_judge_empty: judge report "${options.judgePath}" has 0 judged cases; refusing to write baseline with judge_contract`,
      );
    }
  }

  const promptHash = Array.from(promptHashes)[0] ?? null;

  const casePassMap: Record<string, boolean> = {};
  for (const r of gradeReport.results) {
    casePassMap[r.id] = r.pass;
  }

  const isMultiRun = runs.length > 1 || Boolean(options.repeatRunsMode);
  const p95Runs = runs.map((r) => r.latency_ms.p95);

  const baseline: GateBaseline = {
    schema_version: 1,
    created_at: new Date().toISOString(),
    dataset_sha256: datasetSha256,
    prompt_hash: promptHash,
    pass_rate: gradeReport.summary.pass_rate,
    total_cases: gradeReport.summary.total,
    passed_cases: gradeReport.summary.passed,
    p95_latency_ms: isMultiRun ? Math.max(...p95Runs) : runs[0].latency_ms.p95,
    ...(isMultiRun
      ? {
          p95_latency_runs_ms: p95Runs,
          p95_latency_median_ms: computeMedian(p95Runs),
          baseline_runs: runs.length,
        }
      : {}),
    cost_usd: isMultiRun
      ? Math.max(...runs.map((r) => r.cost_usd))
      : runs[0].cost_usd,
    judge_contract: judgeReport ? judgeReport.contract : null,
    ...(requiredJudgeCaseIds !== undefined
      ? { required_judge_case_ids: requiredJudgeCaseIds }
      : {}),
    judge_ties: judgeReport ? judgeReport.summary.ties : 0,
    human_queue_size: judgeReport ? judgeReport.summary.human_queue_size : 0,
    ...(judgeReport ? { judge_failed: judgeReport.summary.failed } : {}),
    thresholds: { ...DEFAULT_THRESHOLDS },
    case_pass_map: casePassMap,
  };

  await mkdir(path.dirname(path.resolve(options.outPath)), { recursive: true });
  await writeFile(
    options.outPath,
    `${JSON.stringify(baseline, null, 2)}\n`,
    "utf8",
  );
  return baseline;
}

export function formatGateTable(report: GateReport): string {
  const lines: string[] = [];
  lines.push("Gate Check Results:");
  lines.push(
    "Check                  | Status | Baseline | Current  | Threshold",
  );
  lines.push(
    "-----------------------+--------+----------+----------+-------------------------",
  );
  for (const c of report.checks) {
    const status = c.pass ? "PASS" : "FAIL";
    const baseStr = c.baseline === null ? "-" : String(c.baseline);
    const curStr = String(c.current);
    lines.push(
      `${c.name.padEnd(22)} | ${status.padEnd(6)} | ${baseStr.padEnd(8)} | ${curStr.padEnd(8)} | ${c.threshold}`,
    );
  }
  const driftCheck = report.checks.find((c) => c.name === "pass_rate_drop");
  if (driftCheck) {
    lines.push(
      `Drift check (pass_rate_drop): baseline=${String(driftCheck.baseline)} current=${String(driftCheck.current)} ${driftCheck.detail}`,
    );
  }
  if (report.prompt_hash && (report.prompt_hash.baseline || report.prompt_hash.current)) {
    const statusLabel = report.prompt_hash.changed ? "CHANGED" : "MATCH";
    lines.push(
      `Prompt hash (${statusLabel}): baseline=${report.prompt_hash.baseline ?? "none"} current=${report.prompt_hash.current ?? "none"}`,
    );
  }
  if (report.flipped_pass_to_fail.length > 0) {
    lines.push(
      `Flipped pass->fail (${report.flipped_pass_to_fail.length}): ${report.flipped_pass_to_fail.join(", ")}`,
    );
  } else {
    lines.push("Flipped pass->fail (0): none");
  }
  if (report.judge_failed_ids && report.judge_failed_ids.length > 0) {
    lines.push(
      `Judge failed (${report.judge_failed_ids.length}): ${report.judge_failed_ids.join(", ")}`,
    );
  }
  lines.push(`Overall Gate: ${report.pass ? "PASS" : "FAIL"}`);
  return `${lines.join("\n")}\n`;
}

export async function checkGate(options: {
  baselinePath: string;
  reportPath: string;
  runPath: string;
  judgePath?: string;
  casesPath?: string;
  outPath?: string;
}): Promise<{ pass: boolean; report: GateReport; table: string }> {
  const baseline = validateBaseline(
    await readJsonOrThrow(options.baselinePath, "baseline"),
    options.baselinePath,
  );
  const gradeReport = validateGradeReport(
    await readJsonOrThrow(options.reportPath, "grade report"),
    options.reportPath,
  );
  const runSummary = validateRunSummary(
    await readJsonOrThrow(options.runPath, "run summary"),
    options.runPath,
  );
  const judgeReport = options.judgePath
    ? validateJudgeReport(
        await readJsonOrThrow(options.judgePath, "judge report"),
        options.judgePath,
      )
    : null;

  const warnings: string[] = [];
  const baselineDatasetSha = normalizeOptionalHash(baseline.dataset_sha256);
  const runDatasetSha = normalizeOptionalHash(runSummary.dataset_sha256);
  const casesFileSha = options.casesPath
    ? await hashFileSha256(options.casesPath, "cases")
    : null;

  if (runDatasetSha && casesFileSha && runDatasetSha !== casesFileSha) {
    throw new InputError(
      `dataset_sha256_mismatch: run.json has ${runDatasetSha}, --cases "${options.casesPath}" has ${casesFileSha}`,
    );
  }
  if (baselineDatasetSha && runDatasetSha && baselineDatasetSha !== runDatasetSha) {
    throw new InputError(
      `dataset_sha256_mismatch: baseline expects ${baselineDatasetSha}, run.json has ${runDatasetSha}`,
    );
  }
  if (baselineDatasetSha && casesFileSha && baselineDatasetSha !== casesFileSha) {
    throw new InputError(
      `dataset_sha256_mismatch: baseline expects ${baselineDatasetSha}, --cases "${options.casesPath}" has ${casesFileSha}`,
    );
  }

  if (!baselineDatasetSha) {
    const warn = `Warning: baseline "${options.baselinePath}" has no dataset_sha256; skipping dataset hash check`;
    warnings.push(warn);
    process.stderr.write(`${warn}\n`);
  } else if (!runDatasetSha && !casesFileSha) {
    const warn =
      "Warning: current run/cases has no dataset_sha256; skipping dataset hash comparison";
    warnings.push(warn);
    process.stderr.write(`${warn}\n`);
  }

  validateRunAgainstGrade(runSummary, gradeReport, options.runPath);

  const gradeIds = gradeReport.results.map((r) => r.id);
  const baselineIds = Object.keys(baseline.case_pass_map);
  validateCaseCoverage(baselineIds, gradeIds, "grade vs baseline");

  let loadedCases: DatasetCase[] | undefined;
  if (options.casesPath) {
    loadedCases = await loadCases(options.casesPath);
    validateCaseCoverage(
      loadedCases.map((c) => c.id),
      gradeIds,
      "grade vs cases",
    );
  }

  if (baseline.judge_contract !== null && !judgeReport) {
    throw new InputError(
      `missing_judge_report: baseline requires judge_contract (${baseline.judge_contract.judge_model_id} / ${baseline.judge_contract.rubric_version}); pass --judge <judge-report.json>`,
    );
  }

  if (
    baseline.judge_contract !== null &&
    baseline.required_judge_case_ids === undefined &&
    !loadedCases
  ) {
    throw new InputError(
      `missing_cases_for_legacy_baseline: baseline "${options.baselinePath}" has judge_contract without required_judge_case_ids; pass --cases <cases.jsonl> or re-record baseline`,
    );
  }

  if (judgeReport) {
    validateJudgeAgainstGradeAndCases(
      judgeReport,
      gradeReport,
      loadedCases,
      baseline.required_judge_case_ids,
    );
  }

  const th = baseline.thresholds;
  const checks: GateCheckItem[] = [];

  const curPassRate = gradeReport.summary.pass_rate;
  const passRateDrop = Math.round((baseline.pass_rate - curPassRate) * 10000) / 10000;

  checks.push({
    name: "pass_rate_min",
    pass: curPassRate >= th.min_pass_rate,
    baseline: baseline.pass_rate,
    current: curPassRate,
    threshold: `>= ${th.min_pass_rate}`,
    detail: `pass_rate=${curPassRate} (min ${th.min_pass_rate})`,
  });

  checks.push({
    name: "pass_rate_drop",
    pass: passRateDrop <= th.max_pass_rate_drop,
    baseline: baseline.pass_rate,
    current: curPassRate,
    threshold: `drop <= ${th.max_pass_rate_drop}`,
    detail: `drift=${passRateDrop} (max ${th.max_pass_rate_drop})`,
  });

  const p95Limit = Math.min(
    th.max_p95_latency_abs_ms,
    Math.max(baseline.p95_latency_ms * th.max_p95_latency_ratio, th.p95_latency_floor_ms),
  );
  const curP95 = runSummary.latency_ms.p95;
  checks.push({
    name: "p95_latency_ms",
    pass: curP95 <= p95Limit,
    baseline: baseline.p95_latency_ms,
    current: curP95,
    threshold: `<= ${p95Limit}ms`,
    detail: `p95=${curP95}ms (limit ${p95Limit}ms)`,
  });

  const costRatioLimit =
    baseline.cost_usd > 0
      ? Math.min(th.max_cost_abs_usd, baseline.cost_usd * th.max_cost_ratio)
      : th.max_cost_abs_usd;
  const curCost = runSummary.cost_usd;
  checks.push({
    name: "cost_usd",
    pass: curCost <= costRatioLimit,
    baseline: baseline.cost_usd,
    current: curCost,
    threshold: `<= $${Math.round(costRatioLimit * 1e6) / 1e6}`,
    detail: `cost=$${curCost} (limit $${Math.round(costRatioLimit * 1e6) / 1e6})`,
  });

  if (
    typeof runSummary.max_run_cost_usd === "number" &&
    Number.isFinite(runSummary.max_run_cost_usd)
  ) {
    const budgetCap = runSummary.max_run_cost_usd;
    const withinBudget =
      curCost <= budgetCap && runSummary.budget_exceeded !== true;
    checks.push({
      name: "run_budget_usd",
      pass: withinBudget,
      baseline: budgetCap,
      current: curCost,
      threshold: `<= $${budgetCap}`,
      detail: `cost=$${curCost} vs budget=$${budgetCap} (budget_exceeded=${String(Boolean(runSummary.budget_exceeded))})`,
    });
  } else if (runSummary.budget_exceeded === true) {
    checks.push({
      name: "run_budget_usd",
      pass: false,
      baseline: null,
      current: curCost,
      threshold: "budget_exceeded=false",
      detail: `cost=$${curCost} (budget_exceeded=true)`,
    });
  }

  let judgeFailedIds: string[] = [];
  if (judgeReport) {
    const maxJudgeFailures = th.max_judge_failures ?? 0;
    const judgeFailed = judgeReport.summary.failed;
    judgeFailedIds = judgeReport.results
      .filter((r) => r.verdict === "fail")
      .map((r) => r.id);
    checks.push({
      name: "judge_failed",
      pass: judgeFailed <= maxJudgeFailures,
      baseline: baseline.judge_failed ?? 0,
      current: judgeFailed,
      threshold: `<= ${maxJudgeFailures}`,
      detail:
        judgeFailedIds.length > 0
          ? `failed=${judgeFailed} (${judgeFailedIds.join(", ")})`
          : `failed=${judgeFailed} (max ${maxJudgeFailures})`,
    });

    const ties = judgeReport.summary.ties;
    const queueSize = judgeReport.summary.human_queue_size;
    checks.push({
      name: "judge_ties",
      pass: ties <= th.max_judge_ties,
      baseline: baseline.judge_ties,
      current: ties,
      threshold: `<= ${th.max_judge_ties}`,
      detail: `ties=${ties} (max ${th.max_judge_ties})`,
    });
    checks.push({
      name: "human_queue_size",
      pass: queueSize <= th.max_human_queue_size,
      baseline: baseline.human_queue_size,
      current: queueSize,
      threshold: `<= ${th.max_human_queue_size}`,
      detail: `queue=${queueSize} (max ${th.max_human_queue_size})`,
    });

    if (baseline.judge_contract) {
      const sameContract =
        baseline.judge_contract.judge_model_id === judgeReport.contract.judge_model_id &&
        baseline.judge_contract.rubric_version === judgeReport.contract.rubric_version &&
        baseline.judge_contract.prompt_hash === judgeReport.contract.prompt_hash;
      checks.push({
        name: "judge_contract",
        pass: sameContract,
        baseline: baseline.judge_contract.rubric_version,
        current: judgeReport.contract.rubric_version,
        threshold: "exact match",
        detail: sameContract
          ? "judge contract matches baseline"
          : "judge contract drifted from baseline",
      });
    }
  }

  const basePromptHash = baseline.prompt_hash ?? null;
  const curPromptHash = runSummary.prompt_hash ?? null;
  const promptChanged = Boolean(
    basePromptHash && curPromptHash && basePromptHash !== curPromptHash,
  );
  if (basePromptHash && curPromptHash) {
    checks.push({
      name: "prompt_hash",
      pass: !promptChanged,
      baseline: basePromptHash.slice(0, 19),
      current: curPromptHash.slice(0, 19),
      threshold: "exact match",
      detail: promptChanged
        ? "prompt_hash changed vs baseline"
        : "prompt_hash matches baseline",
    });
  }

  const currentById = new Map(gradeReport.results.map((r) => [r.id, r.pass]));
  const flippedPassToFail: string[] = [];
  for (const [id, basePass] of Object.entries(baseline.case_pass_map)) {
    if (basePass && currentById.get(id) !== true) {
      flippedPassToFail.push(id);
    }
  }

  const overallPass = checks.every((c) => c.pass);
  const report: GateReport = {
    pass: overallPass,
    checked_at: new Date().toISOString(),
    baseline_created_at: baseline.created_at,
    checks,
    flipped_pass_to_fail: flippedPassToFail,
    ...(judgeReport ? { judge_failed_ids: judgeFailedIds } : {}),
    prompt_hash: {
      baseline: basePromptHash,
      current: curPromptHash,
      changed: promptChanged,
    },
    warnings,
    summary: {
      baseline_pass_rate: baseline.pass_rate,
      current_pass_rate: curPassRate,
      baseline_p95_latency_ms: baseline.p95_latency_ms,
      current_p95_latency_ms: curP95,
      baseline_cost_usd: baseline.cost_usd,
      current_cost_usd: curCost,
      judge_ties: judgeReport ? judgeReport.summary.ties : null,
      human_queue_size: judgeReport ? judgeReport.summary.human_queue_size : null,
      judge_failed: judgeReport ? judgeReport.summary.failed : null,
    },
  };

  const table = formatGateTable(report);
  if (options.outPath) {
    await mkdir(path.dirname(path.resolve(options.outPath)), { recursive: true });
    await writeFile(
      options.outPath,
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    );
  }

  return { pass: overallPass, report, table };
}
