import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GateBaseline, GateReport } from "../src/gate/index.js";
import { checkGate } from "../src/gate/index.js";
import type { JudgeCaseVerdict, JudgeReport } from "../src/judge/runner.js";
import { startMockServer } from "../src/providers/mockServer.js";
import { runEval } from "../src/runner.js";
import type { GradeReport, RunSummary } from "../src/types.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const TSX_BIN = path.join(ROOT, "node_modules", ".bin", "tsx");
const CLI_PATH = path.join(ROOT, "src", "cli.ts");
const DEFAULT_CONTRACT = path.join(ROOT, "judge", "contract.json");
const GOLDEN_CASES = path.join(ROOT, "datasets", "golden.jsonl");

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "n8n-eval-gate-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function runCli(args: string[]): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(TSX_BIN, [CLI_PATH, ...args], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

async function createSampleArtifacts(
  dir: string,
  overrides?: {
    ids?: string[];
    judgedIds?: string[];
    failedIds?: string[];
    judgeFailedIds?: string[];
    p95?: number;
    costUsd?: number;
    maxRunCostUsd?: number | null;
    budgetExceeded?: boolean;
    errors?: number;
    ties?: number;
    humanQueueSize?: number;
    datasetSha256?: string;
  },
): Promise<{
  casesPath: string;
  reportPath: string;
  runPath: string;
  judgePath: string;
}> {
  const failedSet = new Set(overrides?.failedIds ?? []);
  const judgeFailedSet = new Set(overrides?.judgeFailedIds ?? []);
  const ids = overrides?.ids ?? ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10"];
  const casesLines = ids.map((id, idx) =>
    JSON.stringify({
      id,
      input: `Synthetic case ${id}`,
      graders: [{ type: "equals", path: "label", value: "billing" }],
      ...(idx >= ids.length - 2
        ? { judge: { reference: "Reference reply", key_points: ["refund"] } }
        : {}),
    }),
  );
  const results = ids.map((id) => ({
    id,
    pass: !failedSet.has(id),
    graders: [{ type: "equals", pass: !failedSet.has(id), reason: "ok" }],
  }));
  const passed = results.filter((r) => r.pass).length;

  const gradeReport: GradeReport = {
    results,
    summary: {
      total: ids.length,
      passed,
      failed: ids.length - passed,
      pass_rate: ids.length === 0 ? 0 : passed / ids.length,
      unknown_output_ids: [],
      malformed_output_lines: 0,
    },
  };

  const errors = overrides?.errors ?? 0;
  const runSummary: RunSummary = {
    endpoint: "http://127.0.0.1:9999/v1/respond",
    started_at: "2026-12-09T00:00:00.000Z",
    ended_at: "2026-12-09T00:00:01.000Z",
    duration_ms: 100,
    cases: ids.length,
    succeeded: ids.length - errors,
    errors,
    circuit_opened: false,
    tokens: { input: 200, output: 150, total: 350 },
    cost_usd: overrides?.costUsd ?? 0.0002,
    pricing_note: "mock pricing",
    latency_ms: {
      p50: 10,
      p95: overrides?.p95 ?? 20,
    },
    ...(overrides?.datasetSha256 !== undefined
      ? { dataset_sha256: overrides.datasetSha256 }
      : {}),
    ...(overrides?.maxRunCostUsd !== undefined
      ? { max_run_cost_usd: overrides.maxRunCostUsd }
      : {}),
    ...(overrides?.budgetExceeded !== undefined
      ? { budget_exceeded: overrides.budgetExceeded }
      : {}),
  };

  const contract = JSON.parse(await readFile(DEFAULT_CONTRACT, "utf8")) as JudgeReport["contract"];
  const ties = overrides?.ties ?? 0;
  const humanQueueSize = overrides?.humanQueueSize ?? 0;
  const judgedIds = new Set(
    overrides?.judgedIds ?? ids.slice(Math.max(0, ids.length - 2)),
  );
  let remainingTies = ties;
  let remainingQueue = humanQueueSize;

  const judgeResults: JudgeCaseVerdict[] = ids.map((id) => {
    const codePass = !failedSet.has(id);
    if (!codePass) {
      return {
        id,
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
      };
    }
    if (!judgedIds.has(id)) {
      return {
        id,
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
      };
    }
    let verdict: JudgeCaseVerdict["verdict"] = "pass";
    let queued = false;
    let queueReason: JudgeCaseVerdict["queue_reason"] = null;
    if (judgeFailedSet.has(id)) {
      verdict = "fail";
    } else if (remainingTies > 0) {
      verdict = "tie";
      remainingTies--;
      if (remainingQueue > 0) {
        queued = true;
        queueReason = "low_confidence";
        remainingQueue--;
      }
    }
    return {
      id,
      code_pass: true,
      judge_called: true,
      judge_calls: 3,
      verdict,
      queued,
      queue_reason: queueReason,
      ab_winner: verdict === "fail" ? "reference" : "candidate",
      ba_winner: verdict === "fail" ? "reference" : "candidate",
      padded_winner: verdict === "fail" ? "reference" : "candidate",
      scores: {
        ab_candidate: verdict === "fail" ? 0.2 : 0.9,
        ab_reference: verdict === "fail" ? 0.9 : 0.4,
        ba_candidate: verdict === "fail" ? 0.2 : 0.9,
        ba_reference: verdict === "fail" ? 0.9 : 0.4,
        padded_candidate: verdict === "fail" ? 0.2 : 0.9,
        padded_reference: verdict === "fail" ? 0.9 : 0.4,
        avg_margin: verdict === "fail" ? -0.7 : 0.5,
      },
      judge_model_id: contract.judge_model_id,
      rubric_version: contract.rubric_version,
      prompt_hash: contract.prompt_hash,
    };
  });

  const jCodeFail = judgeResults.filter((r) => r.verdict === "code_fail").length;
  const jSkipped = judgeResults.filter((r) => r.verdict === "skipped_no_spec").length;
  const jPass = judgeResults.filter((r) => r.verdict === "pass").length;
  const jFail = judgeResults.filter((r) => r.verdict === "fail").length;
  const jTie = judgeResults.filter((r) => r.verdict === "tie").length;
  const jQueued = judgeResults.filter((r) => r.queued).length;

  const judgeReport: JudgeReport = {
    contract,
    mode: "fair",
    generator_model: "mock-support-v1",
    generator_family: "mock-gen",
    results: judgeResults,
    summary: {
      total_cases: ids.length,
      code_failed_cases: jCodeFail,
      code_failed_judge_calls: 0,
      judged_cases: jPass + jFail + jTie,
      skipped_no_spec_cases: jSkipped,
      passed: jPass,
      failed: jFail,
      ties: jTie,
      human_queue_size: jQueued,
      total_judge_calls: (jPass + jFail + jTie) * 3,
      swap_disagreements: 0,
      length_bias_flags: 0,
      low_confidence_flags: jTie,
    },
  };

  const casesPath = path.join(dir, "cases.jsonl");
  const reportPath = path.join(dir, "report.json");
  const runPath = path.join(dir, "run.json");
  const judgePath = path.join(dir, "judge.json");

  await mkdir(dir, { recursive: true });
  await writeFile(casesPath, `${casesLines.join("\n")}\n`, "utf8");
  await writeFile(reportPath, JSON.stringify(gradeReport, null, 2), "utf8");
  await writeFile(runPath, JSON.stringify(runSummary, null, 2), "utf8");
  await writeFile(judgePath, JSON.stringify(judgeReport, null, 2), "utf8");

  return { casesPath, reportPath, runPath, judgePath };
}

describe("eval-runner gate baseline and check", () => {
  it("writes valid baseline JSON with case_pass_map, thresholds, and judge_contract", async () => {
    const dir = await makeTempDir();
    const { casesPath, reportPath, runPath, judgePath } = await createSampleArtifacts(dir);
    const baselinePath = path.join(dir, "baseline.json");

    const res = await runCli([
      "gate",
      "baseline",
      "--report",
      reportPath,
      "--run",
      runPath,
      "--judge",
      judgePath,
      "--cases",
      casesPath,
      "--out",
      baselinePath,
    ]);

    expect(res.code).toBe(0);
    const baseline = JSON.parse(await readFile(baselinePath, "utf8")) as GateBaseline;
    expect(baseline.schema_version).toBe(1);
    expect(baseline.pass_rate).toBe(1);
    expect(baseline.dataset_sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(baseline.case_pass_map).toEqual({
      c1: true,
      c2: true,
      c3: true,
      c4: true,
      c5: true,
      c6: true,
      c7: true,
      c8: true,
      c9: true,
      c10: true,
    });
    expect(baseline.thresholds).toBeDefined();
    expect(baseline.thresholds.min_pass_rate).toBe(0.95);
    expect(baseline.judge_contract?.judge_model_id).toBe("mock-judge-v1");
    expect(baseline.judge_contract?.rubric_version).toBe("support-reply-v1");
  });

  it("gate check passes (exit 0), prints readable table, and writes gate.json with pass: true and flipped_pass_to_fail: []", async () => {
    const dir = await makeTempDir();
    const baseDir = path.join(dir, "base");
    const curDir = path.join(dir, "cur");
    const baseArtifacts = await createSampleArtifacts(baseDir);
    const curArtifacts = await createSampleArtifacts(curDir);
    const baselinePath = path.join(dir, "baseline.json");
    const gatePath = path.join(dir, "gate.json");

    await runCli([
      "gate",
      "baseline",
      "--report",
      baseArtifacts.reportPath,
      "--run",
      baseArtifacts.runPath,
      "--judge",
      baseArtifacts.judgePath,
      "--out",
      baselinePath,
    ]);

    const res = await runCli([
      "gate",
      "check",
      "--baseline",
      baselinePath,
      "--report",
      curArtifacts.reportPath,
      "--run",
      curArtifacts.runPath,
      "--judge",
      curArtifacts.judgePath,
      "--out",
      gatePath,
    ]);

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Gate Check Results:");
    expect(res.stdout).toContain("Overall Gate: PASS");

    const gateReport = JSON.parse(await readFile(gatePath, "utf8")) as GateReport;
    expect(gateReport.pass).toBe(true);
    expect(gateReport.flipped_pass_to_fail).toEqual([]);
  });

  it("exits 1 on pass-rate drop and lists exact flipped case IDs in stdout and gate.json", async () => {
    const dir = await makeTempDir();
    const baseDir = path.join(dir, "base");
    const curDir = path.join(dir, "cur");
    const baseArtifacts = await createSampleArtifacts(baseDir);
    const curArtifacts = await createSampleArtifacts(curDir, {
      failedIds: ["c3", "c7"],
    });
    const baselinePath = path.join(dir, "baseline.json");
    const gatePath = path.join(dir, "gate.json");

    await runCli([
      "gate",
      "baseline",
      "--report",
      baseArtifacts.reportPath,
      "--run",
      baseArtifacts.runPath,
      "--judge",
      baseArtifacts.judgePath,
      "--out",
      baselinePath,
    ]);

    const res = await runCli([
      "gate",
      "check",
      "--baseline",
      baselinePath,
      "--report",
      curArtifacts.reportPath,
      "--run",
      curArtifacts.runPath,
      "--judge",
      curArtifacts.judgePath,
      "--out",
      gatePath,
    ]);

    expect(res.code).toBe(1);
    expect(res.stdout).toContain("Overall Gate: FAIL");
    expect(res.stdout).toContain("Flipped pass->fail (2): c3, c7");

    const gateReport = JSON.parse(await readFile(gatePath, "utf8")) as GateReport;
    expect(gateReport.pass).toBe(false);
    expect(gateReport.flipped_pass_to_fail).toEqual(["c3", "c7"]);
  });

  it("exits 1 on p95 latency regression (e.g. 600ms)", async () => {
    const dir = await makeTempDir();
    const baseDir = path.join(dir, "base");
    const curDir = path.join(dir, "cur");
    const baseArtifacts = await createSampleArtifacts(baseDir, { p95: 20 });
    const curArtifacts = await createSampleArtifacts(curDir, { p95: 600 });
    const baselinePath = path.join(dir, "baseline.json");
    const gatePath = path.join(dir, "gate.json");

    await runCli([
      "gate",
      "baseline",
      "--report",
      baseArtifacts.reportPath,
      "--run",
      baseArtifacts.runPath,
      "--judge",
      baseArtifacts.judgePath,
      "--out",
      baselinePath,
    ]);

    const res = await runCli([
      "gate",
      "check",
      "--baseline",
      baselinePath,
      "--report",
      curArtifacts.reportPath,
      "--run",
      curArtifacts.runPath,
      "--judge",
      curArtifacts.judgePath,
      "--out",
      gatePath,
    ]);

    expect(res.code).toBe(1);
    const gateReport = JSON.parse(await readFile(gatePath, "utf8")) as GateReport;
    expect(gateReport.pass).toBe(false);
    const latCheck = gateReport.checks.find((c) => c.name === "p95_latency_ms");
    expect(latCheck?.pass).toBe(false);
  });

  it("exits 1 on cost regression (e.g. cost_usd: 0.05)", async () => {
    const dir = await makeTempDir();
    const baseDir = path.join(dir, "base");
    const curDir = path.join(dir, "cur");
    const baseArtifacts = await createSampleArtifacts(baseDir, { costUsd: 0.0002 });
    const curArtifacts = await createSampleArtifacts(curDir, { costUsd: 0.05 });
    const baselinePath = path.join(dir, "baseline.json");
    const gatePath = path.join(dir, "gate.json");

    await runCli([
      "gate",
      "baseline",
      "--report",
      baseArtifacts.reportPath,
      "--run",
      baseArtifacts.runPath,
      "--judge",
      baseArtifacts.judgePath,
      "--out",
      baselinePath,
    ]);

    const res = await runCli([
      "gate",
      "check",
      "--baseline",
      baselinePath,
      "--report",
      curArtifacts.reportPath,
      "--run",
      curArtifacts.runPath,
      "--judge",
      curArtifacts.judgePath,
      "--out",
      gatePath,
    ]);

    expect(res.code).toBe(1);
    const gateReport = JSON.parse(await readFile(gatePath, "utf8")) as GateReport;
    expect(gateReport.pass).toBe(false);
    const costCheck = gateReport.checks.find((c) => c.name === "cost_usd");
    expect(costCheck?.pass).toBe(false);
  });

  it("exits 1 on judge ties / human queue regression", async () => {
    const dir = await makeTempDir();
    const baseDir = path.join(dir, "base");
    const curDir = path.join(dir, "cur");
    const baseArtifacts = await createSampleArtifacts(baseDir, {
      ties: 0,
      humanQueueSize: 0,
    });
    const curArtifacts = await createSampleArtifacts(curDir, {
      ties: 1,
      humanQueueSize: 1,
    });
    const baselinePath = path.join(dir, "baseline.json");
    const gatePath = path.join(dir, "gate.json");

    await runCli([
      "gate",
      "baseline",
      "--report",
      baseArtifacts.reportPath,
      "--run",
      baseArtifacts.runPath,
      "--judge",
      baseArtifacts.judgePath,
      "--out",
      baselinePath,
    ]);

    const res = await runCli([
      "gate",
      "check",
      "--baseline",
      baselinePath,
      "--report",
      curArtifacts.reportPath,
      "--run",
      curArtifacts.runPath,
      "--judge",
      curArtifacts.judgePath,
      "--out",
      gatePath,
    ]);

    expect(res.code).toBe(1);
    const gateReport = JSON.parse(await readFile(gatePath, "utf8")) as GateReport;
    expect(gateReport.pass).toBe(false);
    expect(gateReport.checks.find((c) => c.name === "judge_ties")?.pass).toBe(false);
    expect(gateReport.checks.find((c) => c.name === "human_queue_size")?.pass).toBe(false);
  });

  it("exits 2 on missing or malformed baseline", async () => {
    const dir = await makeTempDir();
    const curArtifacts = await createSampleArtifacts(dir);

    const resMissing = await runCli([
      "gate",
      "check",
      "--baseline",
      path.join(dir, "does-not-exist.json"),
      "--report",
      curArtifacts.reportPath,
      "--run",
      curArtifacts.runPath,
    ]);
    expect(resMissing.code).toBe(2);

    const malformedPath = path.join(dir, "malformed-baseline.json");
    await writeFile(malformedPath, "{not valid json", "utf8");
    const resMalformed = await runCli([
      "gate",
      "check",
      "--baseline",
      malformedPath,
      "--report",
      curArtifacts.reportPath,
      "--run",
      curArtifacts.runPath,
    ]);
    expect(resMalformed.code).toBe(2);

    const badSchemaPath = path.join(dir, "bad-schema-baseline.json");
    await writeFile(badSchemaPath, JSON.stringify({ pass_rate: 1 }), "utf8");
    const resBadSchema = await runCli([
      "gate",
      "check",
      "--baseline",
      badSchemaPath,
      "--report",
      curArtifacts.reportPath,
      "--run",
      curArtifacts.runPath,
    ]);
    expect(resBadSchema.code).toBe(2);
  });

  it("supports --repeat-runs r1,r2,r3 with max p95, median, and baseline_runs, and passes gate check", async () => {
    const dir = await makeTempDir();
    const r1 = await createSampleArtifacts(path.join(dir, "r1"), {
      p95: 12,
      costUsd: 0.0001,
    });
    const r2 = await createSampleArtifacts(path.join(dir, "r2"), {
      p95: 45,
      costUsd: 0.0003,
    });
    const r3 = await createSampleArtifacts(path.join(dir, "r3"), {
      p95: 20,
      costUsd: 0.0002,
    });
    const baselinePath = path.join(dir, "baseline-repeat.json");
    const gatePath = path.join(dir, "gate-repeat.json");

    const baseRes = await runCli([
      "gate",
      "baseline",
      "--report",
      r3.reportPath,
      "--repeat-runs",
      `${r1.runPath},${r2.runPath},${r3.runPath}`,
      "--judge",
      r3.judgePath,
      "--cases",
      r3.casesPath,
      "--out",
      baselinePath,
    ]);
    expect(baseRes.code).toBe(0);

    const baseline = JSON.parse(
      await readFile(baselinePath, "utf8"),
    ) as GateBaseline;
    expect(baseline.p95_latency_ms).toBe(45);
    expect(baseline.p95_latency_runs_ms).toEqual([12, 45, 20]);
    expect(baseline.p95_latency_median_ms).toBe(20);
    expect(baseline.baseline_runs).toBe(3);
    expect(baseline.cost_usd).toBe(0.0003);

    const checkRes = await runCli([
      "gate",
      "check",
      "--baseline",
      baselinePath,
      "--report",
      r3.reportPath,
      "--run",
      r3.runPath,
      "--judge",
      r3.judgePath,
      "--cases",
      r3.casesPath,
      "--out",
      gatePath,
    ]);
    expect(checkRes.code).toBe(0);
    const gateReport = JSON.parse(
      await readFile(gatePath, "utf8"),
    ) as GateReport;
    expect(gateReport.pass).toBe(true);
  });

  it("supports repeated --run r1 --run r2 with even median and preserves legacy single-run baseline shape", async () => {
    const dir = await makeTempDir();
    const r1 = await createSampleArtifacts(path.join(dir, "r1"), {
      p95: 10,
      costUsd: 0.0002,
    });
    const r2 = await createSampleArtifacts(path.join(dir, "r2"), {
      p95: 35,
      costUsd: 0.0002,
    });
    const multiPath = path.join(dir, "baseline-multi.json");

    const multiRes = await runCli([
      "gate",
      "baseline",
      "--report",
      r1.reportPath,
      "--run",
      r1.runPath,
      "--run",
      r2.runPath,
      "--judge",
      r1.judgePath,
      "--out",
      multiPath,
    ]);
    expect(multiRes.code).toBe(0);

    const multi = JSON.parse(
      await readFile(multiPath, "utf8"),
    ) as GateBaseline;
    expect(multi.p95_latency_ms).toBe(35);
    expect(multi.p95_latency_runs_ms).toEqual([10, 35]);
    expect(multi.p95_latency_median_ms).toBe(22.5);
    expect(multi.baseline_runs).toBe(2);

    // Single-run baseline omits multi-run optional fields and loads cleanly in gate check
    const singlePath = path.join(dir, "baseline-single.json");
    const singleRes = await runCli([
      "gate",
      "baseline",
      "--report",
      r1.reportPath,
      "--run",
      r1.runPath,
      "--judge",
      r1.judgePath,
      "--out",
      singlePath,
    ]);
    expect(singleRes.code).toBe(0);

    const single = JSON.parse(
      await readFile(singlePath, "utf8"),
    ) as GateBaseline;
    expect(single.p95_latency_ms).toBe(10);
    expect(single.p95_latency_runs_ms).toBeUndefined();
    expect(single.p95_latency_median_ms).toBeUndefined();
    expect(single.baseline_runs).toBeUndefined();

    const checkSingle = await runCli([
      "gate",
      "check",
      "--baseline",
      singlePath,
      "--report",
      r1.reportPath,
      "--run",
      r1.runPath,
      "--judge",
      r1.judgePath,
    ]);
    expect(checkSingle.code).toBe(0);

    // Legacy baseline without multi-run fields (baseline/baseline-k3d.json) validates cleanly
    const legacyK3dRaw = await readFile(
      path.join(ROOT, "baseline", "baseline-k3d.json"),
      "utf8",
    );
    const legacyK3d = JSON.parse(legacyK3dRaw) as GateBaseline;
    expect(legacyK3d.p95_latency_runs_ms).toBeUndefined();
    expect(legacyK3d.baseline_runs).toBeUndefined();

    const goldenIds = (await readFile(GOLDEN_CASES, "utf8"))
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { id: string }).id);
    const goldenSample = await createSampleArtifacts(path.join(dir, "golden-sample"), {
      ids: goldenIds,
      judgedIds: ["g15", "g16", "g17", "g18", "g19", "g20"],
      datasetSha256: legacyK3d.dataset_sha256 ?? undefined,
    });

    const checkLegacy = await runCli([
      "gate",
      "check",
      "--baseline",
      path.join(ROOT, "baseline", "baseline-k3d.json"),
      "--report",
      goldenSample.reportPath,
      "--run",
      goldenSample.runPath,
      "--judge",
      goldenSample.judgePath,
      "--cases",
      GOLDEN_CASES,
    ]);
    expect(checkLegacy.code).toBe(0);
  });

  it("exits 2 when repeat-runs have empty segments or inconsistent prompt_hash/dataset_sha256", async () => {
    const dir = await makeTempDir();
    const r1 = await createSampleArtifacts(path.join(dir, "r1"));
    const r2 = await createSampleArtifacts(path.join(dir, "r2"));

    const emptySegRes = await runCli([
      "gate",
      "baseline",
      "--report",
      r1.reportPath,
      "--repeat-runs",
      `${r1.runPath},,${r2.runPath}`,
      "--out",
      path.join(dir, "bad.json"),
    ]);
    expect(emptySegRes.code).toBe(2);

    const run1Json = JSON.parse(await readFile(r1.runPath, "utf8")) as RunSummary;
    const run2Json = JSON.parse(await readFile(r2.runPath, "utf8")) as RunSummary;
    run1Json.prompt_hash = "sha256:aaaa";
    run2Json.prompt_hash = "sha256:bbbb";
    await writeFile(r1.runPath, JSON.stringify(run1Json, null, 2), "utf8");
    await writeFile(r2.runPath, JSON.stringify(run2Json, null, 2), "utf8");

    const mismatchPromptRes = await runCli([
      "gate",
      "baseline",
      "--report",
      r1.reportPath,
      "--repeat-runs",
      `${r1.runPath},${r2.runPath}`,
      "--out",
      path.join(dir, "bad2.json"),
    ]);
    expect(mismatchPromptRes.code).toBe(2);
    expect(mismatchPromptRes.stderr).toContain("Inconsistent prompt_hash");
  });

  it("#1: Codex g15 probe - judge failed=1 or omitting --judge fails the gate", async () => {
    const dir = await makeTempDir();
    const srv = await startMockServer({ port: 0, scenario: "baseline" });
    const runDir = path.join(dir, "run");
    try {
      await runEval({
        casesPath: GOLDEN_CASES,
        endpoint: srv.endpoint,
        outDir: runDir,
      });
    } finally {
      await srv.close();
    }

    // Replace g15 output with generic sentence that passes code graders but fails judge
    const origLines = (
      await readFile(path.join(runDir, "outputs.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const modifiedLines = origLines.map((row) =>
      row.id === "g15" ? { ...row, output: "Thanks for contacting support." } : row,
    );
    const modifiedOutputsPath = path.join(dir, "outputs-g15.jsonl");
    await writeFile(
      modifiedOutputsPath,
      `${modifiedLines.map((r) => JSON.stringify(r)).join("\n")}\n`,
      "utf8",
    );

    const gradePath = path.join(dir, "report.json");
    const gradeRes = await runCli([
      "grade",
      "--cases",
      GOLDEN_CASES,
      "--outputs",
      modifiedOutputsPath,
      "--out",
      gradePath,
      "--min-pass-rate",
      "1.0",
    ]);
    expect(gradeRes.code).toBe(0);

    const judgeDir = path.join(dir, "judge");
    const judgeRes = await runCli([
      "judge",
      "--cases",
      GOLDEN_CASES,
      "--outputs",
      modifiedOutputsPath,
      "--out",
      judgeDir,
      "--contract",
      DEFAULT_CONTRACT,
    ]);
    expect(judgeRes.code).toBe(0);
    const judgeJson = JSON.parse(
      await readFile(path.join(judgeDir, "judge-report.json"), "utf8"),
    ) as JudgeReport;
    expect(judgeJson.summary.failed).toBe(1);
    expect(judgeJson.summary.ties).toBe(0);
    expect(judgeJson.summary.human_queue_size).toBe(0);

    const gatePath = path.join(dir, "gate.json");
    const gateRes = await runCli([
      "gate",
      "check",
      "--baseline",
      path.join(ROOT, "baseline", "baseline.json"),
      "--report",
      gradePath,
      "--run",
      path.join(runDir, "run.json"),
      "--judge",
      path.join(judgeDir, "judge-report.json"),
      "--cases",
      GOLDEN_CASES,
      "--out",
      gatePath,
    ]);
    expect(gateRes.code).toBe(1);
    expect(gateRes.stdout).toContain("Overall Gate: FAIL");
    expect(gateRes.stdout).toContain("Judge failed (1): g15");
    const gateJson = JSON.parse(await readFile(gatePath, "utf8")) as GateReport;
    expect(gateJson.pass).toBe(false);
    expect(gateJson.judge_failed_ids).toEqual(["g15"]);
    expect(gateJson.checks.find((c) => c.name === "judge_failed")?.pass).toBe(false);

    // Omitting --judge when baseline has judge_contract must exit 2
    const omitJudgeRes = await runCli([
      "gate",
      "check",
      "--baseline",
      path.join(ROOT, "baseline", "baseline.json"),
      "--report",
      gradePath,
      "--run",
      path.join(runDir, "run.json"),
      "--cases",
      GOLDEN_CASES,
    ]);
    expect(omitJudgeRes.code).toBe(2);
    expect(omitJudgeRes.stderr).toContain("missing_judge_report");

    // Inconsistent judge summary counts must exit 2
    const badJudgePath = path.join(dir, "bad-judge.json");
    const tamperedJudge = JSON.parse(JSON.stringify(judgeJson)) as JudgeReport;
    tamperedJudge.summary.failed = 0;
    await writeFile(badJudgePath, JSON.stringify(tamperedJudge, null, 2), "utf8");
    const badJudgeRes = await runCli([
      "gate",
      "check",
      "--baseline",
      path.join(ROOT, "baseline", "baseline.json"),
      "--report",
      gradePath,
      "--run",
      path.join(runDir, "run.json"),
      "--judge",
      badJudgePath,
      "--cases",
      GOLDEN_CASES,
    ]);
    expect(badJudgeRes.code).toBe(2);
    expect(badJudgeRes.stderr).toContain("judge_report_inconsistent");
  });

  it("#2: missing/extra/duplicate case IDs and inconsistent grade summary fail gate check and gate baseline (exit 2)", async () => {
    const dir = await makeTempDir();
    const base = await createSampleArtifacts(path.join(dir, "base"));
    const baselinePath = path.join(dir, "baseline.json");
    await runCli([
      "gate",
      "baseline",
      "--report",
      base.reportPath,
      "--run",
      base.runPath,
      "--judge",
      base.judgePath,
      "--cases",
      base.casesPath,
      "--out",
      baselinePath,
    ]);

    // Codex 19-case probe missing c1
    const nineIds = ["c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10"];
    const missing = await createSampleArtifacts(path.join(dir, "missing"), {
      ids: nineIds,
    });
    const missingRes = await runCli([
      "gate",
      "check",
      "--baseline",
      baselinePath,
      "--report",
      missing.reportPath,
      "--run",
      missing.runPath,
      "--judge",
      missing.judgePath,
    ]);
    expect(missingRes.code).toBe(2);
    expect(missingRes.stderr).toContain("case_coverage_mismatch");

    // Extra case ID
    const extra = await createSampleArtifacts(path.join(dir, "extra"), {
      ids: ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10", "c11"],
    });
    const extraRes = await runCli([
      "gate",
      "check",
      "--baseline",
      baselinePath,
      "--report",
      extra.reportPath,
      "--run",
      extra.runPath,
      "--judge",
      extra.judgePath,
    ]);
    expect(extraRes.code).toBe(2);
    expect(extraRes.stderr).toContain("case_coverage_mismatch");

    // Duplicate ID in grade report
    const dupGrade = JSON.parse(
      await readFile(base.reportPath, "utf8"),
    ) as GradeReport;
    dupGrade.results[1].id = "c1";
    const dupReportPath = path.join(dir, "dup-report.json");
    await writeFile(dupReportPath, JSON.stringify(dupGrade, null, 2), "utf8");
    const dupRes = await runCli([
      "gate",
      "check",
      "--baseline",
      baselinePath,
      "--report",
      dupReportPath,
      "--run",
      base.runPath,
      "--judge",
      base.judgePath,
    ]);
    expect(dupRes.code).toBe(2);
    expect(dupRes.stderr).toContain("duplicate case id");

    // Inconsistent summary counts in grade report rejected by gate baseline too
    const badSummaryGrade = JSON.parse(
      await readFile(base.reportPath, "utf8"),
    ) as GradeReport;
    badSummaryGrade.summary.passed = 5;
    const badSummaryPath = path.join(dir, "bad-summary-report.json");
    await writeFile(badSummaryPath, JSON.stringify(badSummaryGrade, null, 2), "utf8");
    const badBaseRes = await runCli([
      "gate",
      "baseline",
      "--report",
      badSummaryPath,
      "--run",
      base.runPath,
      "--judge",
      base.judgePath,
      "--out",
      path.join(dir, "bad-base.json"),
    ]);
    expect(badBaseRes.code).toBe(2);
    expect(badBaseRes.stderr).toContain("grade_report_inconsistent");
  });

  it("#3: Codex hash probe - run.json dataset_sha256 disagreeing with --cases fails both gate check and gate baseline (exit 2)", async () => {
    const dir = await makeTempDir();
    const base = await createSampleArtifacts(path.join(dir, "base"));
    const baselinePath = path.join(dir, "baseline.json");
    const baseOk = await runCli([
      "gate",
      "baseline",
      "--report",
      base.reportPath,
      "--run",
      base.runPath,
      "--judge",
      base.judgePath,
      "--cases",
      base.casesPath,
      "--out",
      baselinePath,
    ]);
    expect(baseOk.code).toBe(0);

    // Mismatched run.json supplied alongside the matching --cases file
    const mismatchedRun = await createSampleArtifacts(path.join(dir, "mismatch"), {
      datasetSha256: `sha256:${"a".repeat(64)}`,
    });
    const checkMismatch = await runCli([
      "gate",
      "check",
      "--baseline",
      baselinePath,
      "--report",
      mismatchedRun.reportPath,
      "--run",
      mismatchedRun.runPath,
      "--judge",
      mismatchedRun.judgePath,
      "--cases",
      base.casesPath,
    ]);
    expect(checkMismatch.code).toBe(2);
    expect(checkMismatch.stderr).toContain("dataset_sha256_mismatch");

    const baseMismatch = await runCli([
      "gate",
      "baseline",
      "--report",
      mismatchedRun.reportPath,
      "--run",
      mismatchedRun.runPath,
      "--judge",
      mismatchedRun.judgePath,
      "--cases",
      base.casesPath,
      "--out",
      path.join(dir, "bad-baseline.json"),
    ]);
    expect(baseMismatch.code).toBe(2);
    expect(baseMismatch.stderr).toContain("dataset_sha256_mismatch");
  });

  it("#9: gate baseline rejects runs with errors, and scripts/record-baseline.sh rejects a failing first run", async () => {
    const dir = await makeTempDir();
    const badRun = await createSampleArtifacts(path.join(dir, "r1"), {
      errors: 3,
      p95: 400,
    });
    const okRun = await createSampleArtifacts(path.join(dir, "r2"), {
      errors: 0,
      p95: 15,
    });

    const baseErrRes = await runCli([
      "gate",
      "baseline",
      "--report",
      okRun.reportPath,
      "--repeat-runs",
      `${badRun.runPath},${okRun.runPath}`,
      "--judge",
      okRun.judgePath,
      "--cases",
      okRun.casesPath,
      "--out",
      path.join(dir, "errored-baseline.json"),
    ]);
    expect(baseErrRes.code).toBe(2);
    expect(baseErrRes.stderr).toContain("baseline_run_has_errors");

    // End-to-end record-baseline.sh probe: run 1 returns 500s, run 2 succeeds
    const { createServer } = await import("node:http");
    const { buildMockResponse } = await import("../src/providers/mockServer.js");
    const goldenRaw = await readFile(GOLDEN_CASES, "utf8");
    const goldenCount = goldenRaw.trim().split("\n").length;
    let reqCount = 0;
    const flakyServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        reqCount++;
        if (reqCount <= goldenCount) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "transient_failure" }));
          return;
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          input?: unknown;
        };
        const resp = buildMockResponse(parsed.input, "baseline");
        res.writeHead(resp.status, { "content-type": "application/json" });
        res.end(JSON.stringify(resp.body));
      });
    });
    await new Promise<void>((resolve) =>
      flakyServer.listen(0, "127.0.0.1", resolve),
    );
    const port = (flakyServer.address() as { port: number }).port;
    const scriptOut = path.join(dir, "recorded-baseline.json");

    try {
      const recRes = await new Promise<{
        code: number | null;
        stdout: string;
        stderr: string;
      }>((resolve, reject) => {
        const child = spawn("bash", ["scripts/record-baseline.sh"], {
          cwd: ROOT,
          env: {
            ...process.env,
            RUNS: "2",
            OUT: scriptOut,
            ENDPOINT: `http://127.0.0.1:${port}/v1/respond`,
            USE_TSX: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c: Buffer) => {
          stdout += c.toString("utf8");
        });
        child.stderr.on("data", (c: Buffer) => {
          stderr += c.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
      expect(recRes.code).toBe(2);
      expect(recRes.stderr).toContain("failed code grading");
      await expect(readFile(scriptOut, "utf8")).rejects.toThrow();
    } finally {
      flakyServer.closeAllConnections?.();
      await new Promise<void>((resolve) => flakyServer.close(() => resolve()));
    }
  }, 30_000);

  it("#12: checkGate latency threshold unit tests with synthetic timings (floor, ratio, absolute cap)", async () => {
    const dir = await makeTempDir();
    // Baseline p95=20 -> limit = min(500, max(20*2, 50)) = 50ms
    const baseSmall = await createSampleArtifacts(path.join(dir, "base-small"), {
      p95: 20,
    });
    const baseSmallPath = path.join(dir, "baseline-small.json");
    await runCli([
      "gate",
      "baseline",
      "--report",
      baseSmall.reportPath,
      "--run",
      baseSmall.runPath,
      "--judge",
      baseSmall.judgePath,
      "--cases",
      baseSmall.casesPath,
      "--out",
      baseSmallPath,
    ]);

    const atFloor = await createSampleArtifacts(path.join(dir, "at-floor"), {
      p95: 50,
    });
    const overFloor = await createSampleArtifacts(path.join(dir, "over-floor"), {
      p95: 51,
    });
    expect(
      (
        await checkGate({
          baselinePath: baseSmallPath,
          reportPath: atFloor.reportPath,
          runPath: atFloor.runPath,
          judgePath: atFloor.judgePath,
          casesPath: baseSmall.casesPath,
        })
      ).pass,
    ).toBe(true);
    expect(
      (
        await checkGate({
          baselinePath: baseSmallPath,
          reportPath: overFloor.reportPath,
          runPath: overFloor.runPath,
          judgePath: overFloor.judgePath,
          casesPath: baseSmall.casesPath,
        })
      ).pass,
    ).toBe(false);

    // Baseline p95=33 -> limit = min(500, max(33*2, 50)) = 66ms
    const baseMed = await createSampleArtifacts(path.join(dir, "base-med"), {
      p95: 33,
    });
    const baseMedPath = path.join(dir, "baseline-med.json");
    await runCli([
      "gate",
      "baseline",
      "--report",
      baseMed.reportPath,
      "--run",
      baseMed.runPath,
      "--judge",
      baseMed.judgePath,
      "--cases",
      baseMed.casesPath,
      "--out",
      baseMedPath,
    ]);
    const at66 = await createSampleArtifacts(path.join(dir, "at-66"), { p95: 66 });
    const at67 = await createSampleArtifacts(path.join(dir, "at-67"), { p95: 67 });
    expect(
      (
        await checkGate({
          baselinePath: baseMedPath,
          reportPath: at66.reportPath,
          runPath: at66.runPath,
          judgePath: at66.judgePath,
          casesPath: baseMed.casesPath,
        })
      ).pass,
    ).toBe(true);
    expect(
      (
        await checkGate({
          baselinePath: baseMedPath,
          reportPath: at67.reportPath,
          runPath: at67.runPath,
          judgePath: at67.judgePath,
          casesPath: baseMed.casesPath,
        })
      ).pass,
    ).toBe(false);

    // Baseline p95=300 -> limit = min(500, max(600, 50)) = 500ms absolute cap
    const baseHigh = await createSampleArtifacts(path.join(dir, "base-high"), {
      p95: 300,
    });
    const baseHighPath = path.join(dir, "baseline-high.json");
    await runCli([
      "gate",
      "baseline",
      "--report",
      baseHigh.reportPath,
      "--run",
      baseHigh.runPath,
      "--judge",
      baseHigh.judgePath,
      "--cases",
      baseHigh.casesPath,
      "--out",
      baseHighPath,
    ]);
    const at500 = await createSampleArtifacts(path.join(dir, "at-500"), { p95: 500 });
    const at501 = await createSampleArtifacts(path.join(dir, "at-501"), { p95: 501 });
    expect(
      (
        await checkGate({
          baselinePath: baseHighPath,
          reportPath: at500.reportPath,
          runPath: at500.runPath,
          judgePath: at500.judgePath,
          casesPath: baseHigh.casesPath,
        })
      ).pass,
    ).toBe(true);
    expect(
      (
        await checkGate({
          baselinePath: baseHighPath,
          reportPath: at501.reportPath,
          runPath: at501.runPath,
          judgePath: at501.judgePath,
          casesPath: baseHigh.casesPath,
        })
      ).pass,
    ).toBe(false);
  });

  it("r2 #1: baseline persists required_judge_case_ids; gate check exits 2 on skipped/uncalled required judge cases without --cases and requires --cases for legacy baselines", async () => {
    const dir = await makeTempDir();
    const committedBaselinePath = path.join(ROOT, "baseline", "baseline.json");
    const committedBaseline = JSON.parse(
      await readFile(committedBaselinePath, "utf8"),
    ) as GateBaseline;
    expect(committedBaseline.required_judge_case_ids).toEqual([
      "g15",
      "g16",
      "g17",
      "g18",
      "g19",
      "g20",
    ]);

    const goldenIds = (await readFile(GOLDEN_CASES, "utf8"))
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { id: string }).id);

    // Codex's exact probe: consistent 20-case grade (20/20) + consistent judge report with 20 skipped_no_spec
    const allSkipped = await createSampleArtifacts(path.join(dir, "all-skipped"), {
      ids: goldenIds,
      judgedIds: [],
      datasetSha256: committedBaseline.dataset_sha256 ?? undefined,
    });

    const noCasesRes = await runCli([
      "gate",
      "check",
      "--baseline",
      committedBaselinePath,
      "--report",
      allSkipped.reportPath,
      "--run",
      allSkipped.runPath,
      "--judge",
      allSkipped.judgePath,
    ]);
    expect(noCasesRes.code).toBe(2);
    expect(noCasesRes.stderr).toContain("judge_report_inconsistent");

    const withCasesRes = await runCli([
      "gate",
      "check",
      "--baseline",
      committedBaselinePath,
      "--report",
      allSkipped.reportPath,
      "--run",
      allSkipped.runPath,
      "--judge",
      allSkipped.judgePath,
      "--cases",
      GOLDEN_CASES,
    ]);
    expect(withCasesRes.code).toBe(2);
    expect(withCasesRes.stderr).toContain("judge_report_inconsistent");

    // Single skipped required case (g20) without --cases -> exit 2
    const partialSkipped = await createSampleArtifacts(
      path.join(dir, "partial-skipped"),
      {
        ids: goldenIds,
        judgedIds: ["g15", "g16", "g17", "g18", "g19"],
        datasetSha256: committedBaseline.dataset_sha256 ?? undefined,
      },
    );
    const partialRes = await runCli([
      "gate",
      "check",
      "--baseline",
      committedBaselinePath,
      "--report",
      partialSkipped.reportPath,
      "--run",
      partialSkipped.runPath,
      "--judge",
      partialSkipped.judgePath,
    ]);
    expect(partialRes.code).toBe(2);
    expect(partialRes.stderr).toContain("judge_report_inconsistent");

    // Fabricated judge_called: false, judge_calls: 0 with verdict: "pass" on g15 -> exit 2
    const validArtifacts = await createSampleArtifacts(path.join(dir, "valid"), {
      ids: goldenIds,
      judgedIds: ["g15", "g16", "g17", "g18", "g19", "g20"],
      datasetSha256: committedBaseline.dataset_sha256 ?? undefined,
    });
    const fabricatedJudge = JSON.parse(
      await readFile(validArtifacts.judgePath, "utf8"),
    ) as JudgeReport;
    const g15Entry = fabricatedJudge.results.find((r) => r.id === "g15")!;
    g15Entry.judge_called = false;
    g15Entry.judge_calls = 0;
    const fabricatedJudgePath = path.join(dir, "fabricated-judge.json");
    await writeFile(
      fabricatedJudgePath,
      JSON.stringify(fabricatedJudge, null, 2),
      "utf8",
    );
    const fabricatedRes = await runCli([
      "gate",
      "check",
      "--baseline",
      committedBaselinePath,
      "--report",
      validArtifacts.reportPath,
      "--run",
      validArtifacts.runPath,
      "--judge",
      fabricatedJudgePath,
    ]);
    expect(fabricatedRes.code).toBe(2);
    expect(fabricatedRes.stderr).toContain("judge_report_inconsistent");

    // Legacy baseline without required_judge_case_ids (baseline-k3d.json) requires --cases (exit 2 if absent, exit 0 when supplied)
    const legacyK3dPath = path.join(ROOT, "baseline", "baseline-k3d.json");
    const legacyNoCases = await runCli([
      "gate",
      "check",
      "--baseline",
      legacyK3dPath,
      "--report",
      validArtifacts.reportPath,
      "--run",
      validArtifacts.runPath,
      "--judge",
      validArtifacts.judgePath,
    ]);
    expect(legacyNoCases.code).toBe(2);
    expect(legacyNoCases.stderr).toContain("missing_cases_for_legacy_baseline");

    const legacyWithCases = await runCli([
      "gate",
      "check",
      "--baseline",
      legacyK3dPath,
      "--report",
      validArtifacts.reportPath,
      "--run",
      validArtifacts.runPath,
      "--judge",
      validArtifacts.judgePath,
      "--cases",
      GOLDEN_CASES,
    ]);
    expect(legacyWithCases.code).toBe(0);

    // Legitimate code_fail on a required judge case (g15) short-circuits legitimately and fails the gate with exit 1 (not exit 2)
    const g15CodeFail = await createSampleArtifacts(
      path.join(dir, "g15-code-fail"),
      {
        ids: goldenIds,
        judgedIds: ["g15", "g16", "g17", "g18", "g19", "g20"],
        failedIds: ["g15"],
        datasetSha256: committedBaseline.dataset_sha256 ?? undefined,
      },
    );
    const codeFailRes = await runCli([
      "gate",
      "check",
      "--baseline",
      committedBaselinePath,
      "--report",
      g15CodeFail.reportPath,
      "--run",
      g15CodeFail.runPath,
      "--judge",
      g15CodeFail.judgePath,
    ]);
    expect(codeFailRes.code).toBe(1);
    expect(codeFailRes.stdout).toContain("Overall Gate: FAIL");
    expect(codeFailRes.stdout).toContain("g15");
  });

  it("r2 #2: gate baseline CLI and scripts/record-baseline.sh refuse (exit 2) failed, tied, or queued judge results and failed graded cases", async () => {
    const dir = await makeTempDir();
    const goldenIds = (await readFile(GOLDEN_CASES, "utf8"))
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { id: string }).id);

    // Codex's exact probe: coherent g15-failing judge report with p95=400ms and 20/20 code pass
    const g15Fail = await createSampleArtifacts(path.join(dir, "g15-fail"), {
      ids: goldenIds,
      judgedIds: ["g15", "g16", "g17", "g18", "g19", "g20"],
      judgeFailedIds: ["g15"],
      p95: 400,
    });
    const outG15 = path.join(dir, "baseline-g15-fail.json");
    const resG15 = await runCli([
      "gate",
      "baseline",
      "--report",
      g15Fail.reportPath,
      "--run",
      g15Fail.runPath,
      "--judge",
      g15Fail.judgePath,
      "--cases",
      GOLDEN_CASES,
      "--out",
      outG15,
    ]);
    expect(resG15.code).toBe(2);
    expect(resG15.stderr).toContain("baseline_judge_failed");
    await expect(readFile(outG15, "utf8")).rejects.toThrow();

    // Tied judge result -> exit 2
    const tied = await createSampleArtifacts(path.join(dir, "tied"), {
      ties: 1,
      humanQueueSize: 0,
    });
    const outTied = path.join(dir, "baseline-tied.json");
    const resTied = await runCli([
      "gate",
      "baseline",
      "--report",
      tied.reportPath,
      "--run",
      tied.runPath,
      "--judge",
      tied.judgePath,
      "--out",
      outTied,
    ]);
    expect(resTied.code).toBe(2);
    expect(resTied.stderr).toContain("baseline_judge_failed");
    await expect(readFile(outTied, "utf8")).rejects.toThrow();

    // Queued judge result -> exit 2
    const queued = await createSampleArtifacts(path.join(dir, "queued"), {
      ties: 1,
      humanQueueSize: 1,
    });
    const outQueued = path.join(dir, "baseline-queued.json");
    const resQueued = await runCli([
      "gate",
      "baseline",
      "--report",
      queued.reportPath,
      "--run",
      queued.runPath,
      "--judge",
      queued.judgePath,
      "--out",
      outQueued,
    ]);
    expect(resQueued.code).toBe(2);
    expect(resQueued.stderr).toContain("baseline_judge_failed");
    await expect(readFile(outQueued, "utf8")).rejects.toThrow();

    // Failed graded case -> exit 2
    const gradeFail = await createSampleArtifacts(path.join(dir, "grade-fail"), {
      failedIds: ["c1"],
    });
    const outGradeFail = path.join(dir, "baseline-grade-fail.json");
    const resGradeFail = await runCli([
      "gate",
      "baseline",
      "--report",
      gradeFail.reportPath,
      "--run",
      gradeFail.runPath,
      "--judge",
      gradeFail.judgePath,
      "--out",
      outGradeFail,
    ]);
    expect(resGradeFail.code).toBe(2);
    expect(resGradeFail.stderr).toContain("baseline_grade_failed");
    await expect(readFile(outGradeFail, "utf8")).rejects.toThrow();

    // scripts/record-baseline.sh path: g15 passes code grading 20/20 but fails semantic judge -> exit 2
    const { createServer } = await import("node:http");
    const { buildMockResponse } = await import("../src/providers/mockServer.js");
    const g15FailServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          case_id?: string;
          input?: unknown;
        };
        const resp = buildMockResponse(parsed.input, "baseline");
        if (parsed.case_id === "g15") {
          resp.body = {
            ...resp.body,
            output: "Thanks for contacting support.",
          };
        }
        res.writeHead(resp.status, { "content-type": "application/json" });
        res.end(JSON.stringify(resp.body));
      });
    });
    await new Promise<void>((resolve) =>
      g15FailServer.listen(0, "127.0.0.1", resolve),
    );
    const port = (g15FailServer.address() as { port: number }).port;
    const scriptOut = path.join(dir, "recorded-judge-fail.json");

    try {
      const recRes = await new Promise<{
        code: number | null;
        stdout: string;
        stderr: string;
      }>((resolve, reject) => {
        const child = spawn("bash", ["scripts/record-baseline.sh"], {
          cwd: ROOT,
          env: {
            ...process.env,
            RUNS: "1",
            OUT: scriptOut,
            ENDPOINT: `http://127.0.0.1:${port}/v1/respond`,
            USE_TSX: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c: Buffer) => {
          stdout += c.toString("utf8");
        });
        child.stderr.on("data", (c: Buffer) => {
          stderr += c.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
      expect(recRes.code).toBe(2);
      expect(recRes.stderr).toContain("judge check non-clean");
      await expect(readFile(scriptOut, "utf8")).rejects.toThrow();
    } finally {
      g15FailServer.closeAllConnections?.();
      await new Promise<void>((resolve) => g15FailServer.close(() => resolve()));
    }
  }, 30_000);

  it("r2 #3: gate check and gate baseline exit 2 on grader-to-case mismatch and contradictory run error counts vs grade report", async () => {
    const dir = await makeTempDir();
    const base = await createSampleArtifacts(path.join(dir, "base"));
    const baselinePath = path.join(dir, "baseline.json");
    const baseRes = await runCli([
      "gate",
      "baseline",
      "--report",
      base.reportPath,
      "--run",
      base.runPath,
      "--judge",
      base.judgePath,
      "--cases",
      base.casesPath,
      "--out",
      baselinePath,
    ]);
    expect(baseRes.code).toBe(0);

    // Codex probe A: case pass=true while its grader has pass=false (summary still 10/10)
    const badCaseTrue = JSON.parse(
      await readFile(base.reportPath, "utf8"),
    ) as GradeReport;
    badCaseTrue.results[0].graders[0].pass = false;
    const badCaseTruePath = path.join(dir, "bad-case-true.json");
    await writeFile(
      badCaseTruePath,
      JSON.stringify(badCaseTrue, null, 2),
      "utf8",
    );

    const checkTrueRes = await runCli([
      "gate",
      "check",
      "--baseline",
      baselinePath,
      "--report",
      badCaseTruePath,
      "--run",
      base.runPath,
      "--judge",
      base.judgePath,
    ]);
    expect(checkTrueRes.code).toBe(2);
    expect(checkTrueRes.stderr).toContain("grade_report_inconsistent");

    const baseTrueRes = await runCli([
      "gate",
      "baseline",
      "--report",
      badCaseTruePath,
      "--run",
      base.runPath,
      "--judge",
      base.judgePath,
      "--out",
      path.join(dir, "should-not-write-1.json"),
    ]);
    expect(baseTrueRes.code).toBe(2);
    expect(baseTrueRes.stderr).toContain("grade_report_inconsistent");

    // Inverse: case pass=false while all graders pass=true
    const badCaseFalse = JSON.parse(
      await readFile(base.reportPath, "utf8"),
    ) as GradeReport;
    badCaseFalse.results[0].pass = false;
    badCaseFalse.summary.passed = 9;
    badCaseFalse.summary.failed = 1;
    badCaseFalse.summary.pass_rate = 0.9;
    const badCaseFalsePath = path.join(dir, "bad-case-false.json");
    await writeFile(
      badCaseFalsePath,
      JSON.stringify(badCaseFalse, null, 2),
      "utf8",
    );
    const checkFalseRes = await runCli([
      "gate",
      "check",
      "--baseline",
      baselinePath,
      "--report",
      badCaseFalsePath,
      "--run",
      base.runPath,
      "--judge",
      base.judgePath,
    ]);
    expect(checkFalseRes.code).toBe(2);
    expect(checkFalseRes.stderr).toContain("grade_report_inconsistent");

    // Codex probe B: run reporting 20 errors alongside a 20/20 grade report -> exit 2
    const goldenIds = (await readFile(GOLDEN_CASES, "utf8"))
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { id: string }).id);
    const allPass20 = await createSampleArtifacts(path.join(dir, "pass20"), {
      ids: goldenIds,
      judgedIds: ["g15", "g16", "g17", "g18", "g19", "g20"],
    });
    const err20Run = JSON.parse(
      await readFile(allPass20.runPath, "utf8"),
    ) as RunSummary;
    err20Run.errors = 20;
    err20Run.succeeded = 0;
    const err20RunPath = path.join(dir, "err20-run.json");
    await writeFile(err20RunPath, JSON.stringify(err20Run, null, 2), "utf8");

    const err20Res = await runCli([
      "gate",
      "check",
      "--baseline",
      path.join(ROOT, "baseline", "baseline.json"),
      "--report",
      allPass20.reportPath,
      "--run",
      err20RunPath,
      "--judge",
      allPass20.judgePath,
      "--cases",
      GOLDEN_CASES,
    ]);
    expect(err20Res.code).toBe(2);
    expect(err20Res.stderr).toContain("run_grade_inconsistent");

    // Partial contradiction: run errors=5, succeeded=5 while grade passed=8, failed=2
    const twoFailed = await createSampleArtifacts(path.join(dir, "two-fail"), {
      failedIds: ["c1", "c2"],
      errors: 5,
    });
    const partialErrRes = await runCli([
      "gate",
      "check",
      "--baseline",
      baselinePath,
      "--report",
      twoFailed.reportPath,
      "--run",
      twoFailed.runPath,
      "--judge",
      twoFailed.judgePath,
    ]);
    expect(partialErrRes.code).toBe(2);
    expect(partialErrRes.stderr).toContain("run_grade_inconsistent");

    // Consistent error + grade fail (errors=2, succeeded=8 with 2 failed graded cases) -> exit 1 (not exit 2)
    const consistentFail = await createSampleArtifacts(
      path.join(dir, "consistent-fail"),
      {
        failedIds: ["c1", "c2"],
        errors: 2,
      },
    );
    const consistentFailRes = await runCli([
      "gate",
      "check",
      "--baseline",
      baselinePath,
      "--report",
      consistentFail.reportPath,
      "--run",
      consistentFail.runPath,
      "--judge",
      consistentFail.judgePath,
    ]);
    expect(consistentFailRes.code).toBe(1);
    expect(consistentFailRes.stdout).toContain("Overall Gate: FAIL");
  });

  it("r2 #4: gate check exits 2 on inconsistent baseline pass_rate, total_cases, or passed_cases vs case_pass_map", async () => {
    const dir = await makeTempDir();
    const committedBaselinePath = path.join(ROOT, "baseline", "baseline.json");
    const committedBaseline = JSON.parse(
      await readFile(committedBaselinePath, "utf8"),
    ) as GateBaseline;

    const goldenIds = (await readFile(GOLDEN_CASES, "utf8"))
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { id: string }).id);
    const cur19 = await createSampleArtifacts(path.join(dir, "cur-19"), {
      ids: goldenIds,
      judgedIds: ["g15", "g16", "g17", "g18", "g19", "g20"],
      failedIds: ["g01"],
      datasetSha256: committedBaseline.dataset_sha256 ?? undefined,
    });

    // Codex's exact probe: change only baseline.pass_rate from 1 to 0 while keeping 20 true entries in case_pass_map
    const badRateBaseline = { ...committedBaseline, pass_rate: 0 };
    const badRatePath = path.join(dir, "bad-rate-baseline.json");
    await writeFile(
      badRatePath,
      JSON.stringify(badRateBaseline, null, 2),
      "utf8",
    );
    const badRateRes = await runCli([
      "gate",
      "check",
      "--baseline",
      badRatePath,
      "--report",
      cur19.reportPath,
      "--run",
      cur19.runPath,
      "--judge",
      cur19.judgePath,
      "--cases",
      GOLDEN_CASES,
    ]);
    expect(badRateRes.code).toBe(2);
    expect(badRateRes.stderr).toContain("baseline_inconsistent");

    // Mismatched total_cases
    const badTotalBaseline = { ...committedBaseline, total_cases: 19 };
    const badTotalPath = path.join(dir, "bad-total-baseline.json");
    await writeFile(
      badTotalPath,
      JSON.stringify(badTotalBaseline, null, 2),
      "utf8",
    );
    const badTotalRes = await runCli([
      "gate",
      "check",
      "--baseline",
      badTotalPath,
      "--report",
      cur19.reportPath,
      "--run",
      cur19.runPath,
      "--judge",
      cur19.judgePath,
      "--cases",
      GOLDEN_CASES,
    ]);
    expect(badTotalRes.code).toBe(2);
    expect(badTotalRes.stderr).toContain("baseline_inconsistent");

    // Mismatched passed_cases
    const badPassedBaseline = { ...committedBaseline, passed_cases: 19 };
    const badPassedPath = path.join(dir, "bad-passed-baseline.json");
    await writeFile(
      badPassedPath,
      JSON.stringify(badPassedBaseline, null, 2),
      "utf8",
    );
    const badPassedRes = await runCli([
      "gate",
      "check",
      "--baseline",
      badPassedPath,
      "--report",
      cur19.reportPath,
      "--run",
      cur19.runPath,
      "--judge",
      cur19.judgePath,
      "--cases",
      GOLDEN_CASES,
    ]);
    expect(badPassedRes.code).toBe(2);
    expect(badPassedRes.stderr).toContain("baseline_inconsistent");
  });
});
