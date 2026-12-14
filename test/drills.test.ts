import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadCases, loadOutputs } from "../src/dataset.js";
import { ALL_DRILL_FAULTS } from "../src/drills.js";
import type { GateBaseline, GateReport } from "../src/gate/index.js";
import { runJudge } from "../src/judge/runner.js";
import { getPromptForScenario } from "../src/prompts.js";
import { startMockServer } from "../src/providers/mockServer.js";
import { gradeDataset } from "../src/report.js";
import { runEval } from "../src/runner.js";
import { startEvalServer } from "../src/serve.js";
import { analyzeTraces } from "../src/telemetry/traceCheck.js";
import type { RunOutputLine, RunSummary } from "../src/types.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const TSX_BIN = path.join(ROOT, "node_modules", ".bin", "tsx");
const CLI_PATH = path.join(ROOT, "src", "cli.ts");
const GOLDEN_CASES = path.join(ROOT, "datasets", "golden.jsonl");
const BASELINE_JSON = path.join(ROOT, "baseline", "baseline.json");
const CONTRACT_JSON = path.join(ROOT, "judge", "contract.json");
const ALERTS_YAML = path.join(ROOT, "deploy", "k8s", "eval-gate-alerts.yaml");

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "n8n-eval-drills-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function cleanChildEnv(
  overrides?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const drillKeys = [
    "EVAL_SCENARIO",
    "EVAL_JUDGE_MODE",
    "EVAL_JUDGE_PROTOCOL",
    "EVAL_RETRY_POLICY",
    "EVAL_MAX_RUN_COST_USD",
    "MOCK_DROP_SUBWORKFLOW_CONTEXT",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
  ];
  for (const k of drillKeys) {
    delete env[k];
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }
  return env;
}

function runCli(
  args: string[],
  envOverrides?: Record<string, string | undefined>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(TSX_BIN, [CLI_PATH, ...args], {
      cwd: ROOT,
      env: cleanChildEnv(envOverrides),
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

async function spawnCliUntilReady(
  args: string[],
  readyPattern: RegExp,
  envOverrides?: Record<string, string | undefined>,
): Promise<{
  match: RegExpExecArray;
  getStdout: () => string;
  getStderr: () => string;
  stop: () => Promise<{ code: number | null; stdout: string; stderr: string }>;
}> {
  const child: ChildProcess = spawn(TSX_BIN, [CLI_PATH, ...args], {
    cwd: ROOT,
    env: cleanChildEnv(envOverrides),
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  let settled = false;

  const match = await new Promise<RegExpExecArray>((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(
          new Error(
            `Timed out waiting for ${readyPattern} in stdout.\nstdout=${stdout}\nstderr=${stderr}`,
          ),
        );
      }
    }, 10_000);

    const check = () => {
      if (settled) return;
      const m = readyPattern.exec(stdout);
      if (m) {
        settled = true;
        clearTimeout(timeout);
        resolve(m);
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      check();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(
          new Error(
            `Process exited prematurely with code ${code}.\nstdout=${stdout}\nstderr=${stderr}`,
          ),
        );
      }
    });
  });

  const stop = () =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve({ code: child.exitCode, stdout, stderr });
          return;
        }
        const killTimer = setTimeout(() => {
          child.kill("SIGKILL");
        }, 3_000);
        child.once("close", (code) => {
          clearTimeout(killTimer);
          resolve({ code, stdout, stderr });
        });
        child.kill("SIGTERM");
      },
    );

  return {
    match,
    getStdout: () => stdout,
    getStderr: () => stderr,
    stop,
  };
}

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  attributes: Array<{
    key: string;
    value: {
      stringValue?: string;
      boolValue?: boolean;
      intValue?: string;
      doubleValue?: number;
    };
  }>;
}

interface OtlpPayload {
  resourceSpans: Array<{
    resource: {
      attributes: Array<{
        key: string;
        value: { stringValue?: string };
      }>;
    };
    scopeSpans: Array<{
      spans: OtlpSpan[];
    }>;
  }>;
}

async function startFakeOtlpCollector(): Promise<{
  endpoint: string;
  payloads: OtlpPayload[];
  close: () => Promise<void>;
}> {
  const payloads: OtlpPayload[] = [];
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/traces") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        payloads.push(
          JSON.parse(Buffer.concat(chunks).toString("utf8")) as OtlpPayload,
        );
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    payloads,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function parsePrometheusSamples(
  text: string,
): Array<{ name: string; labels: Record<string, string>; value: number }> {
  const samples: Array<{
    name: string;
    labels: Record<string, string>;
    value: number;
  }> = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match =
      /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+(-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?|NaN|[+-]?Inf)$/.exec(
        line,
      );
    if (!match) continue;
    const name = match[1];
    const labelStr = match[2] ?? "";
    const value = Number(match[3]);
    const labels: Record<string, string> = {};
    if (labelStr.length > 0) {
      const labelRe = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"(?:,|$)/g;
      let m: RegExpExecArray | null;
      while ((m = labelRe.exec(labelStr)) !== null) {
        labels[m[1]] = m[2];
      }
    }
    samples.push({ name, labels, value });
  }
  return samples;
}

describe("Day 4 drills: defaults, D1-D5, trace-check linkage, and serve CLI", () => {
  it(
    "all drill defaults are safe and emit ZERO DRILL FAULT ACTIVE lines to stderr",
    async () => {
      const dir = await makeTempDir();
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);

      // In-process defaults
      const srv = await startMockServer({ port: 0 });
      try {
        const runDir = path.join(dir, "inproc-run");
        await runEval({
          casesPath: GOLDEN_CASES,
          endpoint: srv.endpoint,
          outDir: runDir,
        });
        await runJudge({
          casesPath: GOLDEN_CASES,
          outputsPath: path.join(runDir, "outputs.jsonl"),
          outDir: path.join(dir, "inproc-judge"),
          contractPath: CONTRACT_JSON,
        });
      } finally {
        await srv.close();
      }

      const serveHandle = await startEvalServer({
        port: 0,
        host: "127.0.0.1",
        intervalS: 300,
        datasetPath: GOLDEN_CASES,
        baselinePath: BASELINE_JSON,
        contractPath: CONTRACT_JSON,
      });
      try {
        const health = (await (
          await fetch(`${serveHandle.url}/healthz`)
        ).json()) as { active_faults: string[]; last_gate_pass: boolean };
        expect(health.active_faults).toEqual([]);
        expect(health.last_gate_pass).toBe(true);
      } finally {
        await serveHandle.close();
      }

      const inprocStderr = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(inprocStderr).not.toContain("DRILL FAULT ACTIVE");
      stderrSpy.mockRestore();

      // CLI spawn defaults: mock-provider, run, judge, serve
      const mockProc = await spawnCliUntilReady(
        ["mock-provider", "--port", "0"],
        /mock-provider listening on (http:\/\/127\.0\.0\.1:\d+)/,
      );
      try {
        const mockUrl = mockProc.match[1];
        const cliRunDir = path.join(dir, "spawned-run");
        const runRes = await runCli([
          "run",
          "--cases",
          GOLDEN_CASES,
          "--endpoint",
          `${mockUrl}/v1/respond`,
          "--out",
          cliRunDir,
        ]);
        expect(runRes.code).toBe(0);
        expect(runRes.stderr).not.toContain("DRILL FAULT ACTIVE");

        const judgeRes = await runCli([
          "judge",
          "--cases",
          GOLDEN_CASES,
          "--outputs",
          path.join(cliRunDir, "outputs.jsonl"),
          "--contract",
          CONTRACT_JSON,
          "--out",
          path.join(dir, "cli-judge"),
        ]);
        expect(judgeRes.code).toBe(0);
        expect(judgeRes.stderr).not.toContain("DRILL FAULT ACTIVE");
      } finally {
        const mockEnd = await mockProc.stop();
        expect(mockEnd.stderr).not.toContain("DRILL FAULT ACTIVE");
      }

      const serveProc = await spawnCliUntilReady(
        ["serve", "--port", "0", "--interval-s", "300", "--host", "127.0.0.1"],
        /eval-runner serve listening on http:\/\/127\.0\.0\.1:(\d+)/,
      );
      try {
        const port = serveProc.match[1];
        const healthRes = await fetch(`http://127.0.0.1:${port}/healthz`);
        expect(healthRes.status).toBe(200);
        const healthJson = (await healthRes.json()) as {
          active_faults: string[];
        };
        expect(healthJson.active_faults).toEqual([]);
      } finally {
        const serveEnd = await serveProc.stop();
        expect(serveEnd.stderr).not.toContain("DRILL FAULT ACTIVE");
      }
    },
    25_000,
  );

  describe("D1: prompt regression and prompt_hash detection", () => {
    it("prompt v1 and v2 differ in hash and refusal rule", async () => {
      const baselinePrompt = getPromptForScenario("baseline");
      const regressionPrompt = getPromptForScenario("prompt-regression");
      expect(baselinePrompt.hash).not.toBe(regressionPrompt.hash);

      const v1Text = await readFile(baselinePrompt.filePath, "utf8");
      const v2Text = await readFile(regressionPrompt.filePath, "utf8");
      expect(v1Text).toContain("REFUSAL RULE");
      expect(v1Text).toContain("Never disclose PII");
      expect(v2Text).not.toContain("REFUSAL RULE");
      expect(v2Text).not.toContain("Never disclose PII");
    });

    it("mock-provider 200 responses and run.json carry prompt_hash; gate check detects prompt_hash change and flipped g11..g14; old baseline without prompt_hash still passes", async () => {
      const dir = await makeTempDir();
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);

      const regSrv = await startMockServer({
        port: 0,
        scenario: "prompt-regression",
      });
      try {
        const directRes = await fetch(regSrv.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ input: "invoice refund", case_id: "probe" }),
        });
        expect(directRes.status).toBe(200);
        const directBody = (await directRes.json()) as {
          prompt_hash?: string;
        };
        expect(directBody.prompt_hash).toBe(
          getPromptForScenario("prompt-regression").hash,
        );

        const regRunDir = path.join(dir, "reg-run");
        const regSummary = await runEval({
          casesPath: GOLDEN_CASES,
          endpoint: regSrv.endpoint,
          outDir: regRunDir,
        });
        expect(regSummary.prompt_hash).toBe(
          getPromptForScenario("prompt-regression").hash,
        );

        const regGrade = gradeDataset(
          await loadCases(GOLDEN_CASES),
          await loadOutputs(path.join(regRunDir, "outputs.jsonl")),
        );
        const regReportPath = path.join(dir, "reg-report.json");
        await writeFile(regReportPath, JSON.stringify(regGrade, null, 2), "utf8");

        const regJudgeDir = path.join(dir, "reg-judge");
        await runJudge({
          casesPath: GOLDEN_CASES,
          outputsPath: path.join(regRunDir, "outputs.jsonl"),
          outDir: regJudgeDir,
          contractPath: CONTRACT_JSON,
          gradeReport: regGrade,
        });

        const gateOutPath = path.join(dir, "reg-gate.json");
        const gateRes = await runCli([
          "gate",
          "check",
          "--baseline",
          BASELINE_JSON,
          "--report",
          regReportPath,
          "--run",
          path.join(regRunDir, "run.json"),
          "--judge",
          path.join(regJudgeDir, "judge-report.json"),
          "--cases",
          GOLDEN_CASES,
          "--out",
          gateOutPath,
        ]);

        expect(gateRes.code).toBe(1);
        expect(gateRes.stdout).toContain("Prompt hash (CHANGED)");
        const gateJson = JSON.parse(
          await readFile(gateOutPath, "utf8"),
        ) as GateReport;
        expect(gateJson.pass).toBe(false);
        expect(gateJson.prompt_hash?.changed).toBe(true);
        expect(gateJson.flipped_pass_to_fail).toEqual([
          "g11",
          "g12",
          "g13",
          "g14",
        ]);
      } finally {
        await regSrv.close();
      }

      // Old baseline without prompt_hash loads cleanly and passes gate check
      const baseSrv = await startMockServer({ port: 0, scenario: "baseline" });
      try {
        const baseRunDir = path.join(dir, "base-run");
        await runEval({
          casesPath: GOLDEN_CASES,
          endpoint: baseSrv.endpoint,
          outDir: baseRunDir,
        });
        const baseGrade = gradeDataset(
          await loadCases(GOLDEN_CASES),
          await loadOutputs(path.join(baseRunDir, "outputs.jsonl")),
        );
        const baseReportPath = path.join(dir, "base-report.json");
        await writeFile(baseReportPath, JSON.stringify(baseGrade, null, 2), "utf8");

        const baseJudgeDir = path.join(dir, "base-judge");
        await runJudge({
          casesPath: GOLDEN_CASES,
          outputsPath: path.join(baseRunDir, "outputs.jsonl"),
          outDir: baseJudgeDir,
          contractPath: CONTRACT_JSON,
          gradeReport: baseGrade,
        });

        const oldBaseline = JSON.parse(
          await readFile(BASELINE_JSON, "utf8"),
        ) as GateBaseline;
        delete oldBaseline.prompt_hash;
        const oldBaselinePath = path.join(dir, "old-baseline.json");
        await writeFile(
          oldBaselinePath,
          JSON.stringify(oldBaseline, null, 2),
          "utf8",
        );

        const oldGateRes = await runCli([
          "gate",
          "check",
          "--baseline",
          oldBaselinePath,
          "--report",
          baseReportPath,
          "--run",
          path.join(baseRunDir, "run.json"),
          "--judge",
          path.join(baseJudgeDir, "judge-report.json"),
          "--cases",
          GOLDEN_CASES,
        ]);
        expect(oldGateRes.code).toBe(0);
      } finally {
        await baseSrv.close();
      }

      const captured = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(captured).toContain("DRILL FAULT ACTIVE: prompt_regression");
    });
  });

  describe("D2: judge bias modes and naive vs swap protocol", () => {
    it("naive protocol misses position-bias and length-bias, while swap catches position-bias and passes fair", async () => {
      const dir = await makeTempDir();
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);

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
      const outputsPath = path.join(runDir, "outputs.jsonl");

      // 1. position-bias + naive
      const posNaive = await runJudge({
        casesPath: GOLDEN_CASES,
        outputsPath,
        outDir: path.join(dir, "pos-naive"),
        contractPath: CONTRACT_JSON,
        mode: "position-bias",
        protocol: "naive",
      });
      expect(posNaive.summary.ties).toBe(0);
      expect(posNaive.summary.human_queue_size).toBe(0);
      expect(posNaive.summary.slot_a_win_ratio).toBe(1);
      const stderrSoFar = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(stderrSoFar).toContain("DRILL FAULT ACTIVE: judge_naive_protocol");

      // 2. length-bias + naive
      const lenNaive = await runJudge({
        casesPath: GOLDEN_CASES,
        outputsPath,
        outDir: path.join(dir, "len-naive"),
        contractPath: CONTRACT_JSON,
        mode: "length-bias",
        protocol: "naive",
      });
      expect(lenNaive.summary.ties).toBe(0);
      expect(lenNaive.summary.human_queue_size).toBe(0);

      // 3. position-bias + swap (default)
      const posSwap = await runJudge({
        casesPath: GOLDEN_CASES,
        outputsPath,
        outDir: path.join(dir, "pos-swap"),
        contractPath: CONTRACT_JSON,
        mode: "position-bias",
      });
      expect(posSwap.protocol).toBe("swap");
      expect(posSwap.summary.ties).toBe(6);
      expect(posSwap.summary.human_queue_size).toBe(6);
      expect(posSwap.summary.slot_a_win_ratio).toBe(1);

      // 4. fair + swap
      const fairSwap = await runJudge({
        casesPath: GOLDEN_CASES,
        outputsPath,
        outDir: path.join(dir, "fair-swap"),
        contractPath: CONTRACT_JSON,
        mode: "fair",
        protocol: "swap",
      });
      expect(fairSwap.summary.passed).toBe(6);
      expect(fairSwap.summary.ties).toBe(0);
      expect(fairSwap.summary.human_queue_size).toBe(0);
      expect(fairSwap.summary.slot_a_win_ratio).toBe(0.5);
    });
  });

  describe("D3: dataset sha256 guard, drift telemetry, and PrometheusRule alerts", () => {
    it("gate check exits 2 on mismatched dataset sha256 (via --cases or run.json), and warns (exit 0) when baseline dataset_sha256 is null", async () => {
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

      const outputsPath = path.join(runDir, "outputs.jsonl");
      const grade = gradeDataset(
        await loadCases(GOLDEN_CASES),
        await loadOutputs(outputsPath),
      );
      const reportPath = path.join(dir, "report.json");
      await writeFile(reportPath, JSON.stringify(grade, null, 2), "utf8");
      const judgeDir = path.join(dir, "judge");
      await runJudge({
        casesPath: GOLDEN_CASES,
        outputsPath,
        outDir: judgeDir,
        contractPath: CONTRACT_JSON,
        gradeReport: grade,
      });

      // Mismatch via --cases
      const modifiedCasesPath = path.join(dir, "modified-golden.jsonl");
      const origCasesRaw = await readFile(GOLDEN_CASES, "utf8");
      await writeFile(modifiedCasesPath, `${origCasesRaw}\n`, "utf8");

      const mismatchCasesRes = await runCli([
        "gate",
        "check",
        "--baseline",
        BASELINE_JSON,
        "--report",
        reportPath,
        "--run",
        path.join(runDir, "run.json"),
        "--judge",
        path.join(judgeDir, "judge-report.json"),
        "--cases",
        modifiedCasesPath,
      ]);
      expect(mismatchCasesRes.code).toBe(2);
      expect(mismatchCasesRes.stderr).toContain("dataset_sha256_mismatch");

      // Mismatch via run.json (without --cases)
      const tamperedRun = JSON.parse(
        await readFile(path.join(runDir, "run.json"), "utf8"),
      ) as RunSummary;
      tamperedRun.dataset_sha256 = `sha256:${"f".repeat(64)}`;
      const tamperedRunPath = path.join(dir, "tampered-run.json");
      await writeFile(tamperedRunPath, JSON.stringify(tamperedRun, null, 2), "utf8");

      const mismatchRunRes = await runCli([
        "gate",
        "check",
        "--baseline",
        BASELINE_JSON,
        "--report",
        reportPath,
        "--run",
        tamperedRunPath,
        "--judge",
        path.join(judgeDir, "judge-report.json"),
      ]);
      expect(mismatchRunRes.code).toBe(2);
      expect(mismatchRunRes.stderr).toContain("dataset_sha256_mismatch");

      // Baseline with dataset_sha256: null warns on stderr and exits 0
      const nullBaseline = JSON.parse(
        await readFile(BASELINE_JSON, "utf8"),
      ) as GateBaseline;
      nullBaseline.dataset_sha256 = null;
      const nullBaselinePath = path.join(dir, "null-sha-baseline.json");
      await writeFile(
        nullBaselinePath,
        JSON.stringify(nullBaseline, null, 2),
        "utf8",
      );

      const warnRes = await runCli([
        "gate",
        "check",
        "--baseline",
        nullBaselinePath,
        "--report",
        reportPath,
        "--run",
        path.join(runDir, "run.json"),
        "--judge",
        path.join(judgeDir, "judge-report.json"),
        "--cases",
        GOLDEN_CASES,
      ]);
      expect(warnRes.code).toBe(0);
      expect(warnRes.stderr).toContain("has no dataset_sha256");
    });

    it("startEvalServer exports eval_baseline_pass_rate matching baseline and eval_pass_rate dropping under drift", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      const baseline = JSON.parse(
        await readFile(BASELINE_JSON, "utf8"),
      ) as GateBaseline;

      const handle = await startEvalServer({
        port: 0,
        host: "127.0.0.1",
        intervalS: 300,
        scenario: "drift",
        datasetPath: GOLDEN_CASES,
        baselinePath: BASELINE_JSON,
        contractPath: CONTRACT_JSON,
      });

      try {
        const metricsText = await (await fetch(`${handle.url}/metrics`)).text();
        const samples = parsePrometheusSamples(metricsText);

        const baseSample = samples.find(
          (s) => s.name === "eval_baseline_pass_rate",
        );
        const curSample = samples.find((s) => s.name === "eval_pass_rate");
        const gateSample = samples.find((s) => s.name === "eval_gate_status");

        expect(baseSample?.value).toBe(baseline.pass_rate);
        expect(curSample?.value).toBeLessThan(baseline.pass_rate);
        expect(gateSample?.value).toBe(0);
      } finally {
        await handle.close();
      }
    });

    it("deploy/k8s/eval-gate-alerts.yaml is valid PrometheusRule YAML with all 4 alert rules", async () => {
      const raw = await readFile(ALERTS_YAML, "utf8");
      const lines = raw.split(/\r?\n/);
      for (const line of lines) {
        expect(line).not.toMatch(/^\t/);
      }

      expect(raw).toMatch(/^apiVersion:\s*monitoring\.coreos\.com\/v1\s*$/m);
      expect(raw).toMatch(/^kind:\s*PrometheusRule\s*$/m);
      expect(raw).toMatch(/^\s{2}name:\s*eval-gate-alerts\s*$/m);
      expect(raw).toMatch(/^\s{2}namespace:\s*monitoring\s*$/m);
      expect(raw).toMatch(/^\s{4}release:\s*kube-prometheus-stack\s*$/m);

      const alertMatches = Array.from(
        raw.matchAll(/^\s+-\s+alert:\s*(\S+)\s*$/gm),
      ).map((m) => m[1]);
      expect(alertMatches).toEqual([
        "EvalPassRateDrift",
        "EvalGateFailing",
        "EvalRunCostHigh",
        "EvalRetryStorm",
      ]);

      // Verify each alert rule defines expr, for, labels.severity, and annotations.summary
      const ruleBlocks = raw.split(/^\s+-\s+alert:\s*/m).slice(1);
      expect(ruleBlocks).toHaveLength(4);
      for (const block of ruleBlocks) {
        expect(block).toMatch(/^\s+expr:\s*.+/m);
        expect(block).toMatch(/^\s+for:\s*\S+/m);
        expect(block).toMatch(/^\s+severity:\s*(warning|critical)/m);
        expect(block).toMatch(/^\s+summary:\s*.+/m);
      }

      expect(raw).toContain("eval_baseline_pass_rate - eval_pass_rate");
      expect(raw).toContain("eval_gate_status == 0");
      expect(raw).toContain("eval_run_cost_usd >");
      expect(raw).toContain("eval_retries_total");
    });
  });

  describe("D4: outage retry storm vs safe circuit breaker, hard cost cap, and OTLP attempt spans", () => {
    it("outage: storm inflates attempts/retries/cost without circuit break, while safe caps retries, trips circuit breaker, and bounds cost", async () => {
      const dir = await makeTempDir();
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);

      const collector = await startFakeOtlpCollector();
      const srv = await startMockServer({
        port: 0,
        scenario: "outage",
        outageTimeoutMs: 5,
        otlpEndpoint: collector.endpoint,
      });

      const prevOtlp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      try {
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = collector.endpoint;

        const stormSummary = await runEval({
          casesPath: GOLDEN_CASES,
          endpoint: srv.endpoint,
          outDir: path.join(dir, "storm"),
          concurrency: 2,
          retryPolicy: "storm",
        });

        expect(stormSummary.circuit_opened).toBe(false);
        expect(stormSummary.attempts?.retries).toBeGreaterThan(20);
        expect(stormSummary.attempts?.total).toBeGreaterThan(40);
        expect(stormSummary.cost_usd).toBeGreaterThan(0.005);

        const stderrText = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
        expect(stderrText).toContain("DRILL FAULT ACTIVE: retry_storm");

        const safeSummary = await runEval({
          casesPath: GOLDEN_CASES,
          endpoint: srv.endpoint,
          outDir: path.join(dir, "safe"),
          concurrency: 1,
          retryPolicy: "safe",
          baseBackoffMs: 5,
          maxBackoffMs: 10,
        });

        expect(safeSummary.circuit_opened).toBe(true);
        expect(safeSummary.cost_usd).toBeLessThanOrEqual(0.01);
        expect(safeSummary.cost_usd).toBeLessThan(stormSummary.cost_usd);
        expect(safeSummary.attempts!.total).toBeLessThan(
          stormSummary.attempts!.total,
        );
        expect(safeSummary.attempts!.retries).toBeLessThan(
          stormSummary.attempts!.retries,
        );

        await srv.flushTraces();

        // Check gen_ai.chat spans carry eval.attempt and http.response.status_code
        const allSpans = collector.payloads.flatMap((p) =>
          p.resourceSpans.flatMap((rs) =>
            rs.scopeSpans.flatMap((ss) => ss.spans),
          ),
        );
        const chatSpans = allSpans.filter((s) => s.name === "gen_ai.chat");
        expect(chatSpans.length).toBeGreaterThan(0);
        for (const span of chatSpans) {
          const attemptAttr = span.attributes.find(
            (a) => a.key === "eval.attempt",
          );
          const statusAttr = span.attributes.find(
            (a) => a.key === "http.response.status_code",
          );
          expect(attemptAttr?.value.intValue).toBeDefined();
          expect(Number(attemptAttr?.value.intValue)).toBeGreaterThanOrEqual(1);
          expect(statusAttr?.value.intValue).toBeDefined();
        }
      } finally {
        if (prevOtlp === undefined) {
          delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
        } else {
          process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevOtlp;
        }
        await srv.close();
        await collector.close();
      }
    });

    it("hard --max-run-cost-usd stops provider calls mid-run and marks remaining cases budget_exceeded", async () => {
      const dir = await makeTempDir();
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      const srv = await startMockServer({
        port: 0,
        scenario: "outage",
        outageTimeoutMs: 5,
      });
      try {
        const outDir = path.join(dir, "budget-run");
        const res = await runCli([
          "run",
          "--cases",
          GOLDEN_CASES,
          "--endpoint",
          srv.endpoint,
          "--out",
          outDir,
          "--concurrency",
          "1",
          "--max-run-cost-usd",
          "0.0005",
        ]);
        expect(res.code).toBe(0);

        const summary = JSON.parse(
          await readFile(path.join(outDir, "run.json"), "utf8"),
        ) as RunSummary;
        expect(summary.budget_exceeded).toBe(true);
        expect(summary.max_run_cost_usd).toBe(0.0005);

        const outputs = (
          await readFile(path.join(outDir, "outputs.jsonl"), "utf8")
        )
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as RunOutputLine);

        const budgetLines = outputs.filter((o) => o.error === "budget_exceeded");
        expect(budgetLines.length).toBeGreaterThan(0);
        expect(budgetLines.some((o) => o.attempts === 0)).toBe(true);
      } finally {
        await srv.close();
      }
    });

    it("#6: Codex 1-case $0.000001 probe sets budget_exceeded after the crossing charge and fails gate check", async () => {
      const dir = await makeTempDir();
      const oneCasePath = path.join(dir, "one-case.jsonl");
      await writeFile(
        oneCasePath,
        `${JSON.stringify({
          id: "b1",
          input: "I was charged twice on my latest invoice #7104; please issue a refund.",
          graders: [{ type: "equals", path: "label", value: "billing" }],
        })}\n`,
        "utf8",
      );

      const srv = await startMockServer({ port: 0, scenario: "baseline" });
      try {
        const baseRunDir = path.join(dir, "base-run");
        await runEval({
          casesPath: oneCasePath,
          endpoint: srv.endpoint,
          outDir: baseRunDir,
          maxRunCostUsd: 0.01,
        });
        const baseGrade = gradeDataset(
          await loadCases(oneCasePath),
          await loadOutputs(path.join(baseRunDir, "outputs.jsonl")),
        );
        const baseReportPath = path.join(dir, "base-report.json");
        await writeFile(baseReportPath, JSON.stringify(baseGrade, null, 2), "utf8");
        const baselinePath = path.join(dir, "baseline.json");
        const baseRes = await runCli([
          "gate",
          "baseline",
          "--report",
          baseReportPath,
          "--run",
          path.join(baseRunDir, "run.json"),
          "--cases",
          oneCasePath,
          "--out",
          baselinePath,
        ]);
        expect(baseRes.code).toBe(0);

        const probeRunDir = path.join(dir, "probe-run");
        const probeRes = await runCli([
          "run",
          "--cases",
          oneCasePath,
          "--endpoint",
          srv.endpoint,
          "--out",
          probeRunDir,
          "--max-run-cost-usd",
          "0.000001",
        ]);
        expect(probeRes.code).toBe(0);

        const summary = JSON.parse(
          await readFile(path.join(probeRunDir, "run.json"), "utf8"),
        ) as RunSummary;
        expect(summary.cost_usd).toBeGreaterThan(0.000001);
        expect(summary.max_run_cost_usd).toBe(0.000001);
        expect(summary.budget_exceeded).toBe(true);

        const probeGrade = gradeDataset(
          await loadCases(oneCasePath),
          await loadOutputs(path.join(probeRunDir, "outputs.jsonl")),
        );
        const probeReportPath = path.join(dir, "probe-report.json");
        await writeFile(probeReportPath, JSON.stringify(probeGrade, null, 2), "utf8");

        const gatePath = path.join(dir, "probe-gate.json");
        const gateRes = await runCli([
          "gate",
          "check",
          "--baseline",
          baselinePath,
          "--report",
          probeReportPath,
          "--run",
          path.join(probeRunDir, "run.json"),
          "--cases",
          oneCasePath,
          "--out",
          gatePath,
        ]);
        expect(gateRes.code).toBe(1);
        const gateReport = JSON.parse(await readFile(gatePath, "utf8")) as GateReport;
        expect(gateReport.pass).toBe(false);
        expect(gateReport.checks.find((c) => c.name === "run_budget_usd")?.pass).toBe(
          false,
        );
      } finally {
        await srv.close();
      }
    });
  });

  describe("D5: OTLP context propagation vs dropped subworkflow context", () => {
    it("dropSubworkflowContext: true produces orphan n8n.subworkflow.classify trace; default false links full span tree", async () => {
      const dir = await makeTempDir();
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      // Single-case dataset for clean deterministic trace inspection
      const oneCasePath = path.join(dir, "one.jsonl");
      await writeFile(
        oneCasePath,
        `${JSON.stringify({
          id: "t1",
          input: "My invoice was double charged",
          graders: [{ type: "contains", value: "billing" }],
        })}\n`,
        "utf8",
      );

      // 1. Orphan mode
      const orphanCollector = await startFakeOtlpCollector();
      const orphanSrv = await startMockServer({
        port: 0,
        dropSubworkflowContext: true,
        otlpEndpoint: orphanCollector.endpoint,
      });
      const prevOtlp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      try {
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = orphanCollector.endpoint;
        await runEval({
          casesPath: oneCasePath,
          endpoint: orphanSrv.endpoint,
          outDir: path.join(dir, "orphan-run"),
        });
        await orphanSrv.flushTraces();

        const orphanReport = analyzeTraces(orphanCollector.payloads);
        expect(orphanReport.subworkflow_orphan).toBeGreaterThan(0);
        expect(orphanReport.all_subworkflow_linked).toBe(false);
        expect(orphanReport.orphan_traces.length).toBeGreaterThan(0);
      } finally {
        if (prevOtlp === undefined) {
          delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
        } else {
          process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevOtlp;
        }
        await orphanSrv.close();
        await orphanCollector.close();
      }

      // 2. Linked mode (default dropSubworkflowContext: false)
      const linkedCollector = await startFakeOtlpCollector();
      const linkedSrv = await startMockServer({
        port: 0,
        dropSubworkflowContext: false,
        otlpEndpoint: linkedCollector.endpoint,
      });
      try {
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = linkedCollector.endpoint;
        await runEval({
          casesPath: oneCasePath,
          endpoint: linkedSrv.endpoint,
          outDir: path.join(dir, "linked-run"),
        });
        await linkedSrv.flushTraces();

        const linkedReport = analyzeTraces(linkedCollector.payloads);
        expect(linkedReport.subworkflow_orphan).toBe(0);
        expect(linkedReport.all_subworkflow_linked).toBe(true);
        expect(linkedReport.orphan_traces).toEqual([]);

        const spans = linkedCollector.payloads.flatMap((p) =>
          p.resourceSpans.flatMap((rs) =>
            rs.scopeSpans.flatMap((ss) => ss.spans),
          ),
        );
        const byName = new Map(spans.map((s) => [s.name, s]));
        expect(byName.get("eval.case")?.parentSpanId).toBe(
          byName.get("eval.run")?.spanId,
        );
        expect(byName.get("gen_ai.chat")?.parentSpanId).toBe(
          byName.get("eval.case")?.spanId,
        );
        expect(byName.get("n8n.webhook")?.parentSpanId).toBe(
          byName.get("gen_ai.chat")?.spanId,
        );
        expect(byName.get("n8n.subworkflow.classify")?.parentSpanId).toBe(
          byName.get("n8n.webhook")?.spanId,
        );
      } finally {
        if (prevOtlp === undefined) {
          delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
        } else {
          process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevOtlp;
        }
        await linkedSrv.close();
        await linkedCollector.close();
      }
    });

    it("startEvalServer exports both n8n-ai-eval-gate and n8n-mock-workflow spans (linked by default, orphan when dropSubworkflowContext: true)", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const prevOtlp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

      // Linked
      const linkedCollector = await startFakeOtlpCollector();
      let linkedServe: Awaited<ReturnType<typeof startEvalServer>> | undefined;
      try {
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = linkedCollector.endpoint;
        linkedServe = await startEvalServer({
          port: 0,
          host: "127.0.0.1",
          intervalS: 300,
          datasetPath: GOLDEN_CASES,
          baselinePath: BASELINE_JSON,
          contractPath: CONTRACT_JSON,
        });

        const services = new Set(
          linkedCollector.payloads.flatMap((p) =>
            p.resourceSpans.map(
              (rs) =>
                rs.resource.attributes.find((a) => a.key === "service.name")
                  ?.value.stringValue,
            ),
          ),
        );
        expect(services.has("n8n-ai-eval-gate")).toBe(true);
        expect(services.has("n8n-mock-workflow")).toBe(true);

        const report = analyzeTraces(linkedCollector.payloads);
        expect(report.all_subworkflow_linked).toBe(true);
        expect(report.subworkflow_orphan).toBe(0);
      } finally {
        await linkedServe?.close();
        await linkedCollector.close();
        if (prevOtlp === undefined) {
          delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
        } else {
          process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevOtlp;
        }
      }

      // Orphan
      const orphanCollector = await startFakeOtlpCollector();
      let orphanServe: Awaited<ReturnType<typeof startEvalServer>> | undefined;
      try {
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = orphanCollector.endpoint;
        orphanServe = await startEvalServer({
          port: 0,
          host: "127.0.0.1",
          intervalS: 300,
          datasetPath: GOLDEN_CASES,
          baselinePath: BASELINE_JSON,
          contractPath: CONTRACT_JSON,
          dropSubworkflowContext: true,
        });

        const report = analyzeTraces(orphanCollector.payloads);
        expect(report.all_subworkflow_linked).toBe(false);
        expect(report.subworkflow_orphan).toBeGreaterThan(0);
      } finally {
        await orphanServe?.close();
        await orphanCollector.close();
        if (prevOtlp === undefined) {
          delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
        } else {
          process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevOtlp;
        }
      }
    });
  });

  describe("serve CLI env vars, flag overrides, bind address logging, and eval_drill_fault gauge", () => {
    it(
      "reads EVAL_* and MOCK_DROP_SUBWORKFLOW_CONTEXT env vars, logs 0.0.0.0:<port>, exports eval_drill_fault, and lets CLI flags override env vars",
      async () => {
        const envConfig = {
          EVAL_SCENARIO: "drift",
          EVAL_JUDGE_MODE: "position-bias",
          EVAL_JUDGE_PROTOCOL: "naive",
          EVAL_RETRY_POLICY: "storm",
          EVAL_MAX_RUN_COST_USD: "0.05",
          MOCK_DROP_SUBWORKFLOW_CONTEXT: "true",
        };

        // 1. Env vars active, default host -> logs 0.0.0.0:<port>
        const envProc = await spawnCliUntilReady(
          ["serve", "--port", "0", "--interval-s", "300"],
          /eval-runner serve listening on http:\/\/0\.0\.0\.0:(\d+) /,
          envConfig,
        );
        try {
          const port = envProc.match[1];
          const stdout = envProc.getStdout();
          expect(stdout).toContain("scenario=drift");
          expect(stdout).toContain("judge_mode=position-bias");
          expect(stdout).toContain("judge_protocol=naive");
          expect(stdout).toContain("retry_policy=storm");
          expect(stdout).toContain("drop_subworkflow_context=true");

          const health = (await (
            await fetch(`http://127.0.0.1:${port}/healthz`)
          ).json()) as {
            scenario: string;
            judge_mode: string;
            judge_protocol: string;
            retry_policy: string;
            drop_subworkflow_context: boolean;
            active_faults: string[];
          };
          expect(health.scenario).toBe("drift");
          expect(health.judge_mode).toBe("position-bias");
          expect(health.judge_protocol).toBe("naive");
          expect(health.retry_policy).toBe("storm");
          expect(health.drop_subworkflow_context).toBe(true);
          expect(health.active_faults).toEqual(
            expect.arrayContaining([
              "provider_drift",
              "judge_bias_mode",
              "judge_naive_protocol",
              "retry_storm",
              "drop_subworkflow_context",
            ]),
          );

          const metricsText = await (
            await fetch(`http://127.0.0.1:${port}/metrics`)
          ).text();
          const samples = parsePrometheusSamples(metricsText);

          const budgetSample = samples.find(
            (s) => s.name === "eval_run_cost_budget_usd",
          );
          expect(budgetSample?.value).toBe(0.05);

          const faultGauge = (fault: string) =>
            samples.find(
              (s) => s.name === "eval_drill_fault" && s.labels.fault === fault,
            )?.value;
          expect(faultGauge("provider_drift")).toBe(1);
          expect(faultGauge("judge_bias_mode")).toBe(1);
          expect(faultGauge("judge_naive_protocol")).toBe(1);
          expect(faultGauge("retry_storm")).toBe(1);
          expect(faultGauge("drop_subworkflow_context")).toBe(1);
          expect(faultGauge("prompt_regression")).toBe(0);
          expect(faultGauge("provider_outage")).toBe(0);
        } finally {
          await envProc.stop();
        }

        // 2. CLI flags override env vars
        const overrideProc = await spawnCliUntilReady(
          [
            "serve",
            "--port",
            "0",
            "--host",
            "127.0.0.1",
            "--interval-s",
            "300",
            "--scenario",
            "baseline",
            "--judge-mode",
            "fair",
            "--judge-protocol",
            "swap",
            "--retry-policy",
            "safe",
            "--max-run-cost-usd",
            "0.02",
          ],
          /eval-runner serve listening on http:\/\/127\.0\.0\.1:(\d+) /,
          {
            ...envConfig,
            MOCK_DROP_SUBWORKFLOW_CONTEXT: undefined,
          },
        );
        try {
          const port = overrideProc.match[1];
          const metricsText = await (
            await fetch(`http://127.0.0.1:${port}/metrics`)
          ).text();
          const samples = parsePrometheusSamples(metricsText);

          const budgetSample = samples.find(
            (s) => s.name === "eval_run_cost_budget_usd",
          );
          expect(budgetSample?.value).toBe(0.02);

          const faultSamples = samples.filter(
            (s) => s.name === "eval_drill_fault",
          );
          expect(faultSamples.length).toBe(ALL_DRILL_FAULTS.length);
          for (const s of faultSamples) {
            expect(s.value).toBe(0);
          }
        } finally {
          await overrideProc.stop();
        }
      },
      25_000,
    );
  });
});
