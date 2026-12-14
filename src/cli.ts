#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { InputError, loadCases, loadOutputs } from "./dataset.js";
import {
  isValidJudgeProtocol,
  isValidRetryPolicy,
  parseBoolEnv,
  VALID_JUDGE_PROTOCOLS,
  VALID_RETRY_POLICIES,
  type JudgeProtocol,
  type RetryPolicy,
} from "./drills.js";
import { buildBaseline, checkGate } from "./gate/index.js";
import {
  isValidJudgeMode,
  VALID_JUDGE_MODES,
  type JudgeMode,
} from "./judge/mockJudge.js";
import { runJudge } from "./judge/runner.js";
import {
  isValidScenario,
  startMockServer,
  VALID_SCENARIOS,
} from "./providers/mockServer.js";
import { gradeDataset } from "./report.js";
import { runEval } from "./runner.js";
import { assertEndpointAllowed } from "./security.js";
import { startEvalServer } from "./serve.js";
import { analyzeTraces, formatTraceCheckReport } from "./telemetry/traceCheck.js";
import type { MockScenario } from "./types.js";

const USAGE = `Usage:
  eval-runner grade         --cases <cases.jsonl> --outputs <outputs.jsonl> --out <report.json> [--min-pass-rate <0..1>]
  eval-runner run           --cases <cases.jsonl> --endpoint <url> --out <dir> [--timeout-ms N] [--concurrency N] [--retry-policy safe|storm] [--max-run-cost-usd N] [--allow-personal-data]
  eval-runner judge         --cases <cases.jsonl> --outputs <outputs.jsonl> --out <dir> [--mode fair|position-bias|length-bias] [--judge-protocol swap|naive] [--generator-model <id>] [--contract <path>] [--allow-unknown-family]
  eval-runner gate baseline --report <report.json> (--run <run.json>... | --repeat-runs <r1.json,r2.json,...>) [--judge <judge-report.json>] [--cases <cases.jsonl>] --out <baseline.json>
  eval-runner gate check    --baseline <baseline.json> --report <report.json> --run <run.json> [--judge <judge-report.json>] [--cases <cases.jsonl>] [--out <gate.json>]
  eval-runner serve         --port <n> [--interval-s N] [--scenario <name>] [--dataset <jsonl>] [--baseline <json>] [--contract <json>] [--judge-mode <mode>] [--judge-protocol swap|naive] [--retry-policy safe|storm] [--max-run-cost-usd N] [--drop-subworkflow-context] [--allow-personal-data] [--host <ip>]
  eval-runner trace-check   --input <traces.json> [--expect-linked] [--expect-orphan] [--json]
  mock-provider             --port <n> [--scenario <name>] [--drop-subworkflow-context]

Options:
  --help, -h                  Show this help message
  --min-pass-rate             Minimum pass rate in [0, 1] for grade (default: 1.0)
  --timeout-ms                Per-request timeout in ms for run (default: 10000)
  --concurrency               Concurrent workers for run (default: 2)
  --scenario                  Mock scenario: ${VALID_SCENARIOS.join(", ")} (default: baseline)
  --mode                      Judge mode: ${VALID_JUDGE_MODES.join(", ")} (default: fair)
  --judge-protocol            Judge protocol: ${VALID_JUDGE_PROTOCOLS.join(", ")} (default: swap)
  --retry-policy              Retry policy: ${VALID_RETRY_POLICIES.join(", ")} (default: safe)
  --max-run-cost-usd          Hard per-run cost budget in USD (default: 0.01 in safe mode)
  --drop-subworkflow-context  Drill switch: omit traceparent on sub-workflow hop
  --allow-personal-data       Drill switch: bypass synthetic-data guard in run/serve
  --repeat-runs               Comma-separated run.json paths for multi-run baseline p95
  --contract                  Judge contract JSON path (default: judge/contract.json)
  --generator-model           Generator model ID for different-family check
  --allow-unknown-family      Allow unknown generator model (default: false; fail-safe exit 2)
`;

function nonEmptyEnv(name: string): string | undefined {
  const val = process.env[name];
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function requireStringFlag(
  values: Record<string, string | boolean | string[] | undefined>,
  name: string,
): string {
  const val = values[name];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new InputError(`Missing required flag --${name}`);
  }
  return val;
}

function parseNumberFlag(
  raw: string | boolean | undefined,
  name: string,
  defaultVal: number,
  opts: { integer?: boolean; min?: number; max?: number },
): number {
  if (raw === undefined) {
    return defaultVal;
  }
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new InputError(`Invalid value for --${name}`);
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new InputError(`Flag --${name} must be a valid number, got "${raw}"`);
  }
  if (opts.integer && !Number.isInteger(num)) {
    throw new InputError(`Flag --${name} must be an integer, got "${raw}"`);
  }
  if (opts.min !== undefined && num < opts.min) {
    throw new InputError(`Flag --${name} must be >= ${opts.min}, got ${num}`);
  }
  if (opts.max !== undefined && num > opts.max) {
    throw new InputError(`Flag --${name} must be <= ${opts.max}, got ${num}`);
  }
  return num;
}

async function handleGrade(args: string[]): Promise<number> {
  const parsed = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      cases: { type: "string" },
      outputs: { type: "string" },
      out: { type: "string" },
      "min-pass-rate": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const casesPath = requireStringFlag(parsed.values, "cases");
  const outputsPath = requireStringFlag(parsed.values, "outputs");
  const outPath = requireStringFlag(parsed.values, "out");
  const minPassRate = parseNumberFlag(
    parsed.values["min-pass-rate"],
    "min-pass-rate",
    1.0,
    { min: 0, max: 1 },
  );

  const cases = await loadCases(casesPath);
  const outputs = await loadOutputs(outputsPath);
  const report = gradeDataset(cases, outputs);

  await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  process.stdout.write(
    `Graded ${report.summary.total} cases: ${report.summary.passed} passed, ${report.summary.failed} failed (pass_rate=${report.summary.pass_rate.toFixed(4)}, min=${minPassRate})\n`,
  );

  return report.summary.pass_rate >= minPassRate ? 0 : 1;
}

async function handleRun(args: string[]): Promise<number> {
  const parsed = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      cases: { type: "string" },
      endpoint: { type: "string" },
      out: { type: "string" },
      "timeout-ms": { type: "string" },
      concurrency: { type: "string" },
      "retry-policy": { type: "string" },
      "max-run-cost-usd": { type: "string" },
      "allow-personal-data": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const casesPath = requireStringFlag(parsed.values, "cases");
  const endpoint = requireStringFlag(parsed.values, "endpoint");
  const outDir = requireStringFlag(parsed.values, "out");
  const timeoutMs = parseNumberFlag(
    parsed.values["timeout-ms"],
    "timeout-ms",
    10_000,
    { integer: true, min: 1 },
  );
  const concurrency = parseNumberFlag(
    parsed.values.concurrency,
    "concurrency",
    2,
    { integer: true, min: 1 },
  );

  const retryPolicyRaw =
    parsed.values["retry-policy"] ?? nonEmptyEnv("EVAL_RETRY_POLICY") ?? "safe";
  if (!isValidRetryPolicy(retryPolicyRaw)) {
    throw new InputError(
      `Invalid --retry-policy "${retryPolicyRaw}". Expected one of: ${VALID_RETRY_POLICIES.join(", ")}`,
    );
  }
  const retryPolicy: RetryPolicy = retryPolicyRaw;

  const rawMaxCost =
    parsed.values["max-run-cost-usd"] ?? nonEmptyEnv("EVAL_MAX_RUN_COST_USD");
  const maxRunCostUsd =
    rawMaxCost !== undefined
      ? parseNumberFlag(rawMaxCost, "max-run-cost-usd", 0.01, { min: 0 })
      : undefined;

  assertEndpointAllowed(endpoint);

  const summary = await runEval({
    casesPath,
    endpoint,
    outDir,
    timeoutMs,
    concurrency,
    retryPolicy,
    maxRunCostUsd,
    allowPersonalData: parsed.values["allow-personal-data"] ?? false,
  });

  process.stdout.write(
    `Ran ${summary.cases} cases: ${summary.succeeded} ok, ${summary.errors} errors, cost=$${summary.cost_usd}, p50=${summary.latency_ms.p50}ms, p95=${summary.latency_ms.p95}ms\n`,
  );
  return 0;
}

async function handleMockProvider(args: string[]): Promise<number> {
  const parsed = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      port: { type: "string" },
      scenario: { type: "string" },
      "drop-subworkflow-context": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const port = parseNumberFlag(parsed.values.port, "port", -1, {
    integer: true,
    min: 0,
    max: 65535,
  });
  if (parsed.values.port === undefined) {
    throw new InputError("Missing required flag --port");
  }

  const scenarioRaw = parsed.values.scenario ?? "baseline";
  if (!isValidScenario(scenarioRaw)) {
    throw new InputError(
      `Invalid --scenario "${scenarioRaw}". Expected one of: ${VALID_SCENARIOS.join(", ")}`,
    );
  }
  const scenario: MockScenario = scenarioRaw;
  const dropSubworkflowContext =
    parsed.values["drop-subworkflow-context"] ??
    parseBoolEnv(process.env.MOCK_DROP_SUBWORKFLOW_CONTEXT);

  const handle = await startMockServer({
    port,
    scenario,
    dropSubworkflowContext,
  });
  process.stdout.write(
    `mock-provider listening on ${handle.url} (scenario=${scenario}, drop_subworkflow_context=${dropSubworkflowContext})\n`,
  );

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      void handle.close().finally(resolve);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });

  return 0;
}

async function handleJudge(args: string[]): Promise<number> {
  const parsed = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      cases: { type: "string" },
      outputs: { type: "string" },
      out: { type: "string" },
      mode: { type: "string" },
      "judge-protocol": { type: "string" },
      "generator-model": { type: "string" },
      contract: { type: "string" },
      "allow-unknown-family": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const casesPath = requireStringFlag(parsed.values, "cases");
  const outputsPath = requireStringFlag(parsed.values, "outputs");
  const outDir = requireStringFlag(parsed.values, "out");
  const modeRaw = parsed.values.mode ?? "fair";
  if (!isValidJudgeMode(modeRaw)) {
    throw new InputError(
      `Invalid --mode "${modeRaw}". Expected one of: ${VALID_JUDGE_MODES.join(", ")}`,
    );
  }
  const mode: JudgeMode = modeRaw;

  const protocolRaw =
    parsed.values["judge-protocol"] ??
    nonEmptyEnv("EVAL_JUDGE_PROTOCOL") ??
    "swap";
  if (!isValidJudgeProtocol(protocolRaw)) {
    throw new InputError(
      `Invalid --judge-protocol "${protocolRaw}". Expected one of: ${VALID_JUDGE_PROTOCOLS.join(", ")}`,
    );
  }
  const protocol: JudgeProtocol = protocolRaw;

  const report = await runJudge({
    casesPath,
    outputsPath,
    outDir,
    mode,
    protocol,
    generatorModel: parsed.values["generator-model"],
    contractPath: parsed.values.contract ?? "judge/contract.json",
    allowUnknownFamily: parsed.values["allow-unknown-family"] ?? false,
  });

  process.stdout.write(
    `Judged ${report.summary.judged_cases}/${report.summary.total_cases} cases (mode=${report.mode}, protocol=${report.protocol}, code_failed=${report.summary.code_failed_cases}, code_fail_judge_calls=${report.summary.code_failed_judge_calls}, pass=${report.summary.passed}, fail=${report.summary.failed}, ties=${report.summary.ties}, queued=${report.summary.human_queue_size}, slot_a_win_ratio=${report.summary.slot_a_win_ratio})\n`,
  );
  return 0;
}

async function handleGate(args: string[]): Promise<number> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(USAGE);
    return args.length === 0 ? 2 : 0;
  }

  const [action, ...rest] = args;
  if (action === "baseline") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: {
        report: { type: "string" },
        run: { type: "string", multiple: true },
        "repeat-runs": { type: "string" },
        judge: { type: "string" },
        cases: { type: "string" },
        out: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (parsed.values.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const reportPath = requireStringFlag(parsed.values, "report");
    const outPath = requireStringFlag(parsed.values, "out");

    const rawRuns = parsed.values.run ?? [];
    const trimmedRuns: string[] = [];
    for (const r of rawRuns) {
      if (r.trim().length === 0) {
        throw new InputError("Invalid empty value for --run");
      }
      trimmedRuns.push(r.trim());
    }

    const repeatRunsRaw = parsed.values["repeat-runs"];
    const repeatRuns: string[] = [];
    if (repeatRunsRaw !== undefined) {
      const segments = repeatRunsRaw.split(",");
      if (segments.some((s) => s.trim().length === 0)) {
        throw new InputError(
          "Invalid --repeat-runs: empty path segment",
        );
      }
      for (const s of segments) {
        repeatRuns.push(s.trim());
      }
    }

    const runPaths = [...trimmedRuns, ...repeatRuns];
    if (runPaths.length === 0) {
      throw new InputError("Missing required flag --run or --repeat-runs");
    }

    const baseline = await buildBaseline({
      reportPath,
      runPaths,
      repeatRunsMode: Boolean(repeatRunsRaw !== undefined || runPaths.length > 1),
      judgePath: parsed.values.judge,
      casesPath: parsed.values.cases,
      outPath,
    });
    const runsSuffix =
      baseline.baseline_runs !== undefined
        ? `, runs=${baseline.baseline_runs}, median_p95=${baseline.p95_latency_median_ms}ms`
        : "";
    process.stdout.write(
      `Wrote baseline ${outPath}: cases=${baseline.total_cases}, pass_rate=${baseline.pass_rate}, p95=${baseline.p95_latency_ms}ms${runsSuffix}, cost=$${baseline.cost_usd}\n`,
    );
    return 0;
  }

  if (action === "check") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: {
        baseline: { type: "string" },
        report: { type: "string" },
        run: { type: "string" },
        judge: { type: "string" },
        cases: { type: "string" },
        out: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (parsed.values.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const baselinePath = requireStringFlag(parsed.values, "baseline");
    const reportPath = requireStringFlag(parsed.values, "report");
    const runPath = requireStringFlag(parsed.values, "run");
    const result = await checkGate({
      baselinePath,
      reportPath,
      runPath,
      judgePath: parsed.values.judge,
      casesPath: parsed.values.cases,
      outPath: parsed.values.out,
    });
    process.stdout.write(result.table);
    return result.pass ? 0 : 1;
  }

  throw new InputError(`Unknown gate action "${action}". Expected "baseline" or "check"`);
}

async function handleServe(args: string[]): Promise<number> {
  const parsed = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      port: { type: "string" },
      host: { type: "string" },
      "interval-s": { type: "string" },
      scenario: { type: "string" },
      dataset: { type: "string" },
      baseline: { type: "string" },
      contract: { type: "string" },
      "judge-mode": { type: "string" },
      "judge-protocol": { type: "string" },
      "retry-policy": { type: "string" },
      "max-run-cost-usd": { type: "string" },
      "drop-subworkflow-context": { type: "boolean" },
      "allow-personal-data": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const port = parseNumberFlag(parsed.values.port, "port", 9464, {
    integer: true,
    min: 0,
    max: 65535,
  });
  const intervalS = parseNumberFlag(parsed.values["interval-s"], "interval-s", 30, {
    integer: true,
    min: 1,
  });
  const scenarioRaw =
    parsed.values.scenario ?? nonEmptyEnv("EVAL_SCENARIO") ?? "baseline";
  if (!isValidScenario(scenarioRaw)) {
    throw new InputError(
      `Invalid --scenario "${scenarioRaw}". Expected one of: ${VALID_SCENARIOS.join(", ")}`,
    );
  }
  const judgeModeRaw =
    parsed.values["judge-mode"] ?? nonEmptyEnv("EVAL_JUDGE_MODE") ?? "fair";
  if (!isValidJudgeMode(judgeModeRaw)) {
    throw new InputError(
      `Invalid --judge-mode "${judgeModeRaw}". Expected one of: ${VALID_JUDGE_MODES.join(", ")}`,
    );
  }
  const judgeProtocolRaw =
    parsed.values["judge-protocol"] ??
    nonEmptyEnv("EVAL_JUDGE_PROTOCOL") ??
    "swap";
  if (!isValidJudgeProtocol(judgeProtocolRaw)) {
    throw new InputError(
      `Invalid --judge-protocol "${judgeProtocolRaw}". Expected one of: ${VALID_JUDGE_PROTOCOLS.join(", ")}`,
    );
  }
  const retryPolicyRaw =
    parsed.values["retry-policy"] ?? nonEmptyEnv("EVAL_RETRY_POLICY") ?? "safe";
  if (!isValidRetryPolicy(retryPolicyRaw)) {
    throw new InputError(
      `Invalid --retry-policy "${retryPolicyRaw}". Expected one of: ${VALID_RETRY_POLICIES.join(", ")}`,
    );
  }
  const rawMaxCost =
    parsed.values["max-run-cost-usd"] ?? nonEmptyEnv("EVAL_MAX_RUN_COST_USD");
  const maxRunCostUsd =
    rawMaxCost !== undefined
      ? parseNumberFlag(rawMaxCost, "max-run-cost-usd", 0.01, { min: 0 })
      : undefined;
  const dropSubworkflowContext =
    parsed.values["drop-subworkflow-context"] ??
    parseBoolEnv(process.env.MOCK_DROP_SUBWORKFLOW_CONTEXT);

  const handle = await startEvalServer({
    port,
    host: parsed.values.host ?? "0.0.0.0",
    intervalS,
    scenario: scenarioRaw,
    datasetPath: parsed.values.dataset ?? "datasets/golden.jsonl",
    baselinePath: parsed.values.baseline ?? "baseline/baseline.json",
    contractPath: parsed.values.contract ?? "judge/contract.json",
    judgeMode: judgeModeRaw,
    judgeProtocol: judgeProtocolRaw,
    retryPolicy: retryPolicyRaw,
    maxRunCostUsd,
    dropSubworkflowContext,
    allowPersonalData: parsed.values["allow-personal-data"] ?? false,
  });

  process.stdout.write(
    `eval-runner serve listening on ${handle.bindUrl} (scenario=${scenarioRaw}, judge_mode=${judgeModeRaw}, judge_protocol=${judgeProtocolRaw}, retry_policy=${retryPolicyRaw}, drop_subworkflow_context=${dropSubworkflowContext}, interval=${intervalS}s)\n`,
  );

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      void handle.close().finally(resolve);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });

  return 0;
}

async function handleTraceCheck(args: string[]): Promise<number> {
  const parsed = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      input: { type: "string" },
      "expect-linked": { type: "boolean" },
      "expect-orphan": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const inputPath = requireStringFlag(parsed.values, "input");
  let raw: string;
  try {
    raw = await readFile(inputPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new InputError(`Cannot read trace file "${inputPath}": ${msg}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new InputError(`Malformed JSON in trace file "${inputPath}": ${msg}`);
  }

  const report = analyzeTraces(json);
  if (parsed.values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatTraceCheckReport(report));
  }

  if (parsed.values["expect-linked"] && !report.all_subworkflow_linked) {
    return 1;
  }
  if (
    parsed.values["expect-orphan"] &&
    report.subworkflow_orphan === 0 &&
    report.orphan_traces.length === 0
  ) {
    return 1;
  }
  return 0;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    process.stdout.write(USAGE);
    return 0;
  }

  const [subcommand, ...rest] = argv;
  try {
    switch (subcommand) {
      case "grade":
        return await handleGrade(rest);
      case "run":
        return await handleRun(rest);
      case "judge":
        return await handleJudge(rest);
      case "gate":
        return await handleGate(rest);
      case "serve":
        return await handleServe(rest);
      case "trace-check":
        return await handleTraceCheck(rest);
      case "mock-provider":
        return await handleMockProvider(rest);
      default:
        throw new InputError(`Unknown subcommand "${subcommand}"`);
    }
  } catch (err) {
    if (err instanceof InputError) {
      process.stderr.write(`Error: ${err.message}\n`);
      return 2;
    }
    if (
      err instanceof TypeError &&
      (err as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS")
    ) {
      process.stderr.write(`Usage error: ${err.message}\n`);
      return 2;
    }
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Unexpected error: ${msg}\n`);
    return 2;
  }
}

void main().then((code) => {
  process.exitCode = code;
});
