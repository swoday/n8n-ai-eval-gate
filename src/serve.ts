import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { loadCases, loadOutputs } from "./dataset.js";
import {
  ALL_DRILL_FAULTS,
  DEFAULT_MAX_RUN_COST_USD,
  type DrillFaultName,
  type JudgeProtocol,
  type RetryPolicy,
} from "./drills.js";
import { checkGate } from "./gate/index.js";
import type { JudgeMode } from "./judge/mockJudge.js";
import { runJudge } from "./judge/runner.js";
import { startMockServer } from "./providers/mockServer.js";
import { gradeDataset } from "./report.js";
import { runEval } from "./runner.js";
import { newTraceId, OtlpTracer } from "./telemetry/otlp.js";
import { MetricsRegistry } from "./telemetry/prometheus.js";
import type { MockScenario, RunOutputLine } from "./types.js";

export interface ServeOptions {
  port: number;
  host?: string;
  intervalS?: number;
  scenario?: MockScenario;
  datasetPath?: string;
  baselinePath?: string;
  contractPath?: string;
  judgeMode?: JudgeMode;
  judgeProtocol?: JudgeProtocol;
  retryPolicy?: RetryPolicy;
  maxRunCostUsd?: number;
  dropSubworkflowContext?: boolean;
  allowPersonalData?: boolean;
  suiteName?: string;
}

export interface ServeHandle {
  server: Server;
  port: number;
  url: string;
  bindUrl: string;
  registry: MetricsRegistry;
  runCycle: () => Promise<void>;
  close: () => Promise<void>;
}

/**
 * Starts the in-cluster Prometheus exporter + periodic evaluation runner (`eval-runner serve`).
 * Starts an in-process mock provider on 127.0.0.1 and exposes /metrics + /healthz on host:port.
 */
export async function startEvalServer(options: ServeOptions): Promise<ServeHandle> {
  const host = options.host ?? "0.0.0.0";
  const intervalS = options.intervalS ?? 30;
  const scenario: MockScenario = options.scenario ?? "baseline";
  const datasetPath = options.datasetPath ?? "datasets/golden.jsonl";
  const baselinePath = options.baselinePath ?? "baseline/baseline.json";
  const contractPath = options.contractPath ?? "judge/contract.json";
  const judgeMode: JudgeMode = options.judgeMode ?? "fair";
  const judgeProtocol: JudgeProtocol = options.judgeProtocol ?? "swap";
  const retryPolicy: RetryPolicy = options.retryPolicy ?? "safe";
  const maxRunCostUsd = options.maxRunCostUsd;
  const dropSubworkflowContext = options.dropSubworkflowContext ?? false;
  const allowPersonalData = options.allowPersonalData ?? false;
  const suiteName =
    options.suiteName ??
    path.basename(datasetPath, path.extname(datasetPath));

  const registry = new MetricsRegistry();
  const mockHandle = await startMockServer({
    port: 0,
    scenario,
    dropSubworkflowContext,
  });

  const activeFaults = new Set<DrillFaultName>();
  if (scenario === "prompt-regression") activeFaults.add("prompt_regression");
  if (judgeProtocol === "naive") activeFaults.add("judge_naive_protocol");
  if (judgeMode !== "fair") activeFaults.add("judge_bias_mode");
  if (scenario === "drift") activeFaults.add("provider_drift");
  if (retryPolicy === "storm") activeFaults.add("retry_storm");
  if (scenario === "outage") activeFaults.add("provider_outage");
  if (dropSubworkflowContext) activeFaults.add("drop_subworkflow_context");
  if (allowPersonalData) activeFaults.add("allow_personal_data");

  let cycleCount = 0;
  let lastCycleAt: string | null = null;
  let lastGatePass: boolean | null = null;
  let lastPassRate: number | null = null;
  let lastCycleError: string | null = null;
  let running = false;

  const runCycle = async (): Promise<void> => {
    if (running) return;
    running = true;

    let workDir: string | null = null;
    let tracer: OtlpTracer | null = null;
    let rootSpan: ReturnType<OtlpTracer["startSpan"]> | null = null;
    const caseSpanMap = new Map<string, string>();

    try {
      try {
        workDir = await mkdtemp(path.join(os.tmpdir(), "n8n-eval-serve-"));
        tracer = new OtlpTracer();
        const traceId = newTraceId();
        rootSpan = tracer.startSpan("eval.run", {
          traceId,
          attributes: {
            "eval.suite": suiteName,
            "eval.scenario": scenario,
            "eval.dataset": datasetPath,
            "eval.retry_policy": retryPolicy,
            "judge.protocol": judgeProtocol,
            mock: true,
          },
        });

        const runDir = path.join(workDir, "run");
        const judgeDir = path.join(workDir, "judge");
        const reportPath = path.join(workDir, "report.json");

        const runSummary = await runEval({
          casesPath: datasetPath,
          endpoint: mockHandle.endpoint,
          outDir: runDir,
          retryPolicy,
          maxRunCostUsd,
          allowPersonalData,
          tracer,
          traceId,
          parentSpanId: rootSpan.spanId,
          onCaseSpan: (caseId, spanId) => {
            caseSpanMap.set(caseId, spanId);
          },
        });

        const cases = await loadCases(datasetPath);
        const outputsPath = path.join(runDir, "outputs.jsonl");
        const outputs = await loadOutputs(outputsPath);
        const gradeReport = gradeDataset(cases, outputs);
        await writeFile(
          reportPath,
          `${JSON.stringify(gradeReport, null, 2)}\n`,
          "utf8",
        );

        for (const r of gradeReport.results) {
          const gSpan = tracer.startSpan("eval.grader", {
            traceId,
            parentSpanId: caseSpanMap.get(r.id),
            attributes: {
              "eval.case_id": r.id,
              "eval.grader_pass": r.pass,
              "eval.grader_count": r.graders.length,
              mock: true,
            },
          });
          if (!r.pass) {
            gSpan.setStatus(false, "code_grader_failed");
          }
          gSpan.end();
        }

        const judgeReport = await runJudge({
          casesPath: datasetPath,
          outputsPath,
          outDir: judgeDir,
          contractPath,
          mode: judgeMode,
          protocol: judgeProtocol,
          gradeReport,
          tracer,
          traceId,
          caseSpanMap,
        });

        const gate = await checkGate({
          baselinePath,
          reportPath,
          runPath: path.join(runDir, "run.json"),
          judgePath: path.join(judgeDir, "judge-report.json"),
          casesPath: datasetPath,
        });

        const rawOutputs = await readFile(outputsPath, "utf8");
        for (const line of rawOutputs.split(/\r?\n/)) {
          if (!line.trim()) continue;
          const parsed = JSON.parse(line) as RunOutputLine;
          if (
            parsed.error !== "circuit_open" &&
            !(parsed.error === "budget_exceeded" && (parsed.attempts ?? 0) === 0)
          ) {
            registry.observeHistogram(
              "eval_latency_seconds",
              { suite: suiteName, scenario },
              parsed.latency_ms / 1000,
            );
          }
        }

        registry.setGauge(
          "eval_pass_rate",
          { suite: suiteName, scenario },
          gradeReport.summary.pass_rate,
        );
        registry.setGauge(
          "eval_baseline_pass_rate",
          { suite: suiteName, scenario },
          gate.report.summary.baseline_pass_rate,
        );
        registry.incCounter(
          "eval_cost_usd",
          { suite: suiteName, scenario, pricing: "mock" },
          runSummary.cost_usd,
        );
        registry.setGauge(
          "eval_run_cost_usd",
          { suite: suiteName, scenario, pricing: "mock" },
          runSummary.cost_usd,
        );
        registry.setGauge(
          "eval_run_cost_budget_usd",
          { suite: suiteName, scenario },
          maxRunCostUsd ?? DEFAULT_MAX_RUN_COST_USD,
        );
        registry.incCounter(
          "eval_tokens_total",
          { suite: suiteName, scenario, direction: "input", pricing: "mock" },
          runSummary.tokens.input,
        );
        registry.incCounter(
          "eval_tokens_total",
          { suite: suiteName, scenario, direction: "output", pricing: "mock" },
          runSummary.tokens.output,
        );

        if (runSummary.attempts) {
          for (const [outcome, count] of Object.entries(
            runSummary.attempts.by_outcome,
          )) {
            registry.incCounter(
              "eval_attempts_total",
              { suite: suiteName, scenario, outcome },
              count,
            );
          }
          registry.incCounter(
            "eval_retries_total",
            { suite: suiteName, scenario, retry_policy: retryPolicy },
            runSummary.attempts.retries,
          );
        }

        registry.setGauge(
          "eval_circuit_state",
          { suite: suiteName, scenario },
          runSummary.circuit_opened ? 1 : 0,
        );

        for (const jr of judgeReport.results) {
          registry.incCounter(
            "eval_judge_verdicts_total",
            { suite: suiteName, scenario, verdict: jr.verdict },
            1,
          );
        }
        registry.setGauge(
          "eval_judge_slot_a_win_ratio",
          {
            suite: suiteName,
            scenario,
            protocol: judgeProtocol,
            mode: judgeMode,
          },
          judgeReport.summary.slot_a_win_ratio ?? 0,
        );
        registry.setGauge(
          "eval_human_queue_size",
          { suite: suiteName, scenario },
          judgeReport.summary.human_queue_size,
        );
        registry.setGauge(
          "eval_gate_status",
          { suite: suiteName, scenario },
          gate.pass ? 1 : 0,
        );
        registry.setGauge(
          "eval_cycle_error",
          { suite: suiteName, scenario },
          0,
        );
        registry.incCounter(
          "eval_runs_total",
          { suite: suiteName, scenario, status: gate.pass ? "pass" : "fail" },
          1,
        );
        for (const fault of ALL_DRILL_FAULTS) {
          registry.setGauge(
            "eval_drill_fault",
            { fault },
            activeFaults.has(fault) ? 1 : 0,
          );
        }

        rootSpan.setAttribute("eval.pass_rate", gradeReport.summary.pass_rate);
        rootSpan.setAttribute("eval.gate_pass", gate.pass);
        rootSpan.setAttribute("eval.cost_usd", runSummary.cost_usd);
        if (!gate.pass) {
          rootSpan.setStatus(false, "gate_failed");
          const failed = gate.report.checks
            .filter((c) => !c.pass)
            .map(
              (c) =>
                `${c.name} baseline=${String(c.baseline)} current=${String(c.current)} threshold=${c.threshold}`,
            );
          const promptPart = gate.report.prompt_hash?.changed
            ? "; prompt_hash=changed"
            : "";
          process.stderr.write(
            `serve gate FAIL (scenario=${scenario}): ${failed.join("; ")}; flipped=${gate.report.flipped_pass_to_fail.join(",") || "none"}${promptPart}\n`,
          );
        }

        cycleCount++;
        lastCycleAt = new Date().toISOString();
        lastGatePass = gate.pass;
        lastPassRate = gradeReport.summary.pass_rate;
        lastCycleError = null;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        lastCycleError = errMsg;
        lastGatePass = false;
        lastCycleAt = new Date().toISOString();
        registry.setGauge("eval_gate_status", { suite: suiteName, scenario }, 0);
        registry.setGauge("eval_cycle_error", { suite: suiteName, scenario }, 1);
        registry.incCounter(
          "eval_runs_total",
          { suite: suiteName, scenario, status: "error" },
          1,
        );
        rootSpan?.setAttribute("eval.cycle_error", errMsg);
        rootSpan?.setStatus(false, errMsg);
        throw err;
      } finally {
        rootSpan?.end();
        await mockHandle.flushTraces().catch((e) => {
          process.stderr.write(
            `serve cleanup error (mock flushTraces): ${e instanceof Error ? e.message : String(e)}\n`,
          );
        });
        if (tracer) {
          await tracer.flush().catch((e) => {
            process.stderr.write(
              `serve cleanup error (tracer flush): ${e instanceof Error ? e.message : String(e)}\n`,
            );
          });
        }
        if (workDir) {
          await rm(workDir, { recursive: true, force: true }).catch((e) => {
            process.stderr.write(
              `serve cleanup error (rm workDir): ${e instanceof Error ? e.message : String(e)}\n`,
            );
          });
        }
      }
    } finally {
      running = false;
    }
  };

  let server: Server | undefined;
  let timer: NodeJS.Timeout | undefined;

  try {
    await runCycle();

    server = createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0];
      if (req.method === "GET" && urlPath === "/metrics") {
        const body = registry.render();
        res.writeHead(200, {
          "content-type": "text/plain; version=0.0.4; charset=utf-8",
          "content-length": Buffer.byteLength(body),
        });
        res.end(body);
        return;
      }
      if (req.method === "GET" && urlPath === "/healthz") {
        const isErr = lastCycleError !== null;
        const statusCode = isErr ? 503 : 200;
        const payload = JSON.stringify({
          status: isErr ? "error" : "ok",
          error: lastCycleError,
          suite: suiteName,
          scenario,
          judge_mode: judgeMode,
          judge_protocol: judgeProtocol,
          retry_policy: retryPolicy,
          drop_subworkflow_context: dropSubworkflowContext,
          active_faults: Array.from(activeFaults),
          cycles: cycleCount,
          last_cycle_at: lastCycleAt,
          last_gate_pass: lastGatePass,
          last_pass_rate: lastPassRate,
        });
        res.writeHead(statusCode, {
          "content-type": "application/json; charset=utf-8",
          "content-length": Buffer.byteLength(payload),
        });
        res.end(payload);
        return;
      }
      const notFound = JSON.stringify({ error: "not_found" });
      res.writeHead(404, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(notFound),
      });
      res.end(notFound);
    });

    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(options.port, host, () => {
        server!.removeListener("error", reject);
        resolve();
      });
    });

    timer = setInterval(() => {
      void runCycle().catch((err) => {
        process.stderr.write(
          `serve cycle error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      });
    }, intervalS * 1000);
    timer.unref();
  } catch (err) {
    if (timer) {
      clearInterval(timer);
    }
    if (server && server.listening) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await mockHandle.close().catch(() => {});
    throw err;
  }

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  const boundHost = addr.address || host;
  const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;

  const close = async (): Promise<void> => {
    if (timer) {
      clearInterval(timer);
    }
    server!.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => {
      server!.close((err) => (err ? reject(err) : resolve()));
    });
    await mockHandle.close();
  };

  return {
    server,
    port: boundPort,
    url: `http://${displayHost}:${boundPort}`,
    bindUrl: `http://${boundHost}:${boundPort}`,
    registry,
    runCycle,
    close,
  };
}
