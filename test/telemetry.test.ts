import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as mockServerMod from "../src/providers/mockServer.js";
import { runEval } from "../src/runner.js";
import { startEvalServer } from "../src/serve.js";
import { OtlpTracer } from "../src/telemetry/otlp.js";
import {
  LATENCY_BUCKETS_SECONDS,
  MetricsRegistry,
} from "../src/telemetry/prometheus.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const GOLDEN_CASES = path.join(ROOT, "datasets", "golden.jsonl");
const BASELINE_JSON = path.join(ROOT, "baseline", "baseline.json");
const CONTRACT_JSON = path.join(ROOT, "judge", "contract.json");

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "n8n-eval-telemetry-"));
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

interface ParsedSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

interface ParsedProm {
  helps: Map<string, string>;
  types: Map<string, string>;
  samples: ParsedSample[];
}

function parsePrometheusExposition(text: string): ParsedProm {
  const helps = new Map<string, string>();
  const types = new Map<string, string>();
  const samples: ParsedSample[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("# HELP ")) {
      const rest = line.slice("# HELP ".length);
      const sp = rest.indexOf(" ");
      expect(sp).toBeGreaterThan(0);
      helps.set(rest.slice(0, sp), rest.slice(sp + 1));
      continue;
    }
    if (line.startsWith("# TYPE ")) {
      const rest = line.slice("# TYPE ".length);
      const sp = rest.indexOf(" ");
      expect(sp).toBeGreaterThan(0);
      types.set(rest.slice(0, sp), rest.slice(sp + 1));
      continue;
    }
    if (line.startsWith("#")) continue;

    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+(-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?|NaN|[+-]?Inf)$/.exec(
      line,
    );
    expect(match, `Invalid Prometheus line: ${line}`).not.toBeNull();
    if (!match) continue;

    const name = match[1];
    const labelStr = match[2] ?? "";
    const value = Number(match[3]);
    const labels: Record<string, string> = {};
    if (labelStr.length > 0) {
      const labelRe = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"(?:,|$)/g;
      let m: RegExpExecArray | null;
      while ((m = labelRe.exec(labelStr)) !== null) {
        labels[m[1]] = m[2].replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\\\/g, "\\");
      }
    }
    samples.push({ name, labels, value });
  }

  return { helps, types, samples };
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

interface OtlpExportPayload {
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

function getAttr(
  span: OtlpSpan,
  key: string,
): OtlpSpan["attributes"][number]["value"] | undefined {
  return span.attributes.find((a) => a.key === key)?.value;
}

describe("telemetry: Prometheus, OTLP traces, and serve mode", () => {
  it("renders valid Prometheus 0.0.4 exposition with HELP, TYPE, mock pricing labels, and monotonic cumulative histogram buckets", () => {
    const registry = new MetricsRegistry();
    registry.setGauge("eval_pass_rate", { suite: "golden", scenario: "baseline" }, 1);
    registry.incCounter("eval_cost_usd", { suite: "golden", scenario: "baseline", pricing: "mock" }, 0.0002);
    registry.incCounter("eval_tokens_total", { suite: "golden", scenario: "baseline", direction: "input", pricing: "mock" }, 120);
    registry.incCounter("eval_tokens_total", { suite: "golden", scenario: "baseline", direction: "output", pricing: "mock" }, 80);
    registry.incCounter("eval_judge_verdicts_total", { suite: "golden", scenario: "baseline", verdict: "pass" }, 6);
    registry.setGauge("eval_human_queue_size", { suite: "golden", scenario: "baseline" }, 0);
    registry.setGauge("eval_gate_status", { suite: "golden", scenario: "baseline" }, 1);
    registry.incCounter("eval_runs_total", { suite: "golden", scenario: "baseline", status: "pass" }, 1);

    const observations = [0.003, 0.02, 0.2, 3.0];
    for (const obs of observations) {
      registry.observeHistogram("eval_latency_seconds", { suite: "golden", scenario: "baseline" }, obs);
    }

    const parsed = parsePrometheusExposition(registry.render());

    const expectedMetrics = [
      "eval_pass_rate",
      "eval_cost_usd",
      "eval_tokens_total",
      "eval_latency_seconds",
      "eval_judge_verdicts_total",
      "eval_human_queue_size",
      "eval_gate_status",
      "eval_runs_total",
    ];
    for (const name of expectedMetrics) {
      expect(parsed.helps.has(name)).toBe(true);
      expect(parsed.types.has(name)).toBe(true);
    }

    const costSamples = parsed.samples.filter((s) => s.name === "eval_cost_usd");
    expect(costSamples.length).toBeGreaterThan(0);
    for (const s of costSamples) {
      expect(s.labels.pricing).toBe("mock");
    }

    const tokenSamples = parsed.samples.filter((s) => s.name === "eval_tokens_total");
    expect(tokenSamples.some((s) => s.labels.direction === "input" && s.labels.pricing === "mock")).toBe(true);
    expect(tokenSamples.some((s) => s.labels.direction === "output" && s.labels.pricing === "mock")).toBe(true);

    const bucketSamples = parsed.samples.filter((s) => s.name === "eval_latency_seconds_bucket");
    const expectedLes = [...LATENCY_BUCKETS_SECONDS.map(String), "+Inf"];
    expect(bucketSamples.map((b) => b.labels.le)).toEqual(expectedLes);

    for (let i = 1; i < bucketSamples.length; i++) {
      expect(bucketSamples[i].value).toBeGreaterThanOrEqual(bucketSamples[i - 1].value);
    }
    expect(bucketSamples[bucketSamples.length - 1].value).toBe(observations.length);

    const sumSample = parsed.samples.find((s) => s.name === "eval_latency_seconds_sum");
    const countSample = parsed.samples.find((s) => s.name === "eval_latency_seconds_count");
    expect(sumSample?.value).toBeCloseTo(
      observations.reduce((a, b) => a + b, 0),
      8,
    );
    expect(countSample?.value).toBe(observations.length);
  });

  it("exports W3C traceparent and OTLP eval.run -> eval.case -> gen_ai.chat span tree, and ignores unreachable OTLP endpoints", async () => {
    const dir = await makeTempDir();
    const casesPath = path.join(dir, "cases.jsonl");
    await writeFile(
      casesPath,
      `${JSON.stringify({
        id: "t1",
        input: "hello",
        graders: [{ type: "contains", value: "ok" }],
      })}\n`,
      "utf8",
    );

    const receivedTraceparents: string[] = [];
    const sutServer = createServer((req, res) => {
      const tp = req.headers.traceparent;
      if (typeof tp === "string") {
        receivedTraceparents.push(tp);
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            output: "ok",
            usage: { input_tokens: 7, output_tokens: 3 },
            model: "mock-support-v1",
          }),
        );
      });
    });

    const receivedOtlp: OtlpExportPayload[] = [];
    const otlpServer = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/traces") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          receivedOtlp.push(
            JSON.parse(Buffer.concat(chunks).toString("utf8")) as OtlpExportPayload,
          );
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{}");
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => sutServer.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => otlpServer.listen(0, "127.0.0.1", resolve));
    const sutPort = (sutServer.address() as AddressInfo).port;
    const otlpPort = (otlpServer.address() as AddressInfo).port;

    const prevOtlp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    try {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${otlpPort}`;
      const summary = await runEval({
        casesPath,
        endpoint: `http://127.0.0.1:${sutPort}/v1/respond`,
        outDir: path.join(dir, "run1"),
      });
      expect(summary.succeeded).toBe(1);

      expect(receivedTraceparents).toHaveLength(1);
      expect(receivedTraceparents[0]).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

      expect(receivedOtlp).toHaveLength(1);
      const resourceAttrs = receivedOtlp[0].resourceSpans[0].resource.attributes;
      expect(
        resourceAttrs.find((a) => a.key === "service.name")?.value.stringValue,
      ).toBe("n8n-ai-eval-gate");

      const spans = receivedOtlp[0].resourceSpans[0].scopeSpans[0].spans;
      const runSpan = spans.find((s) => s.name === "eval.run");
      const caseSpan = spans.find((s) => s.name === "eval.case");
      const chatSpan = spans.find((s) => s.name === "gen_ai.chat");

      expect(runSpan).toBeDefined();
      expect(caseSpan).toBeDefined();
      expect(chatSpan).toBeDefined();

      expect(runSpan?.parentSpanId).toBeUndefined();
      expect(caseSpan?.parentSpanId).toBe(runSpan?.spanId);
      expect(chatSpan?.parentSpanId).toBe(caseSpan?.spanId);

      expect(getAttr(chatSpan!, "gen_ai.request.model")?.stringValue).toBe("mock-support-v1");
      expect(getAttr(chatSpan!, "gen_ai.usage.input_tokens")?.intValue).toBe("7");
      expect(getAttr(chatSpan!, "gen_ai.usage.output_tokens")?.intValue).toBe("3");
      expect(getAttr(chatSpan!, "mock")?.boolValue).toBe(true);

      // Now verify unreachable OTLP endpoint never breaks runEval or OtlpTracer.flush
      const deadServer = createServer();
      await new Promise<void>((resolve) => deadServer.listen(0, "127.0.0.1", resolve));
      const deadPort = (deadServer.address() as AddressInfo).port;
      await new Promise<void>((resolve) => deadServer.close(() => resolve()));

      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${deadPort}`;
      const unreachableSummary = await runEval({
        casesPath,
        endpoint: `http://127.0.0.1:${sutPort}/v1/respond`,
        outDir: path.join(dir, "run2"),
      });
      expect(unreachableSummary.succeeded).toBe(1);

      const directTracer = new OtlpTracer({ endpoint: `http://127.0.0.1:${deadPort}` });
      const s = directTracer.startSpan("test.span");
      s.end();
      await expect(directTracer.flush()).resolves.toBeUndefined();
    } finally {
      if (prevOtlp === undefined) {
        delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      } else {
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevOtlp;
      }
      sutServer.closeAllConnections?.();
      otlpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => sutServer.close(() => resolve()));
      await new Promise<void>((resolve) => otlpServer.close(() => resolve()));
    }
  });

  it("startEvalServer completes first cycle before returning and serves /healthz and /metrics with all 8 eval_* metrics", async () => {
    const handle = await startEvalServer({
      port: 0,
      host: "127.0.0.1",
      intervalS: 300,
      scenario: "baseline",
      datasetPath: GOLDEN_CASES,
      baselinePath: BASELINE_JSON,
      contractPath: CONTRACT_JSON,
      judgeMode: "fair",
    });

    try {
      const healthRes = await fetch(`${handle.url}/healthz`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as {
        status: string;
        cycles: number;
        last_gate_pass: boolean;
        last_pass_rate: number;
      };
      expect(healthJson.status).toBe("ok");
      expect(healthJson.cycles).toBeGreaterThanOrEqual(1);
      expect(healthJson.last_gate_pass).toBe(true);
      expect(healthJson.last_pass_rate).toBe(1);

      const metricsRes = await fetch(`${handle.url}/metrics`);
      expect(metricsRes.status).toBe(200);
      expect(metricsRes.headers.get("content-type")).toContain(
        "text/plain; version=0.0.4",
      );
      const metricsBody = await metricsRes.text();
      const parsed = parsePrometheusExposition(metricsBody);

      const requiredMetricSamples = [
        "eval_pass_rate",
        "eval_cost_usd",
        "eval_tokens_total",
        "eval_latency_seconds_bucket",
        "eval_judge_verdicts_total",
        "eval_human_queue_size",
        "eval_gate_status",
        "eval_runs_total",
      ];
      for (const metricName of requiredMetricSamples) {
        expect(
          parsed.samples.some((s) => s.name === metricName),
          `Expected sample for ${metricName}`,
        ).toBe(true);
      }
    } finally {
      await handle.close();
    }
  });

  it("#8: serve sets eval_gate_status=0, eval_cycle_error=1, /healthz 503 on cycle error (and recovers), and closes mock server on startup failure", async () => {
    const dir = await makeTempDir();
    const tempBaselinePath = path.join(dir, "baseline.json");
    await copyFile(BASELINE_JSON, tempBaselinePath);

    const handle = await startEvalServer({
      port: 0,
      host: "127.0.0.1",
      intervalS: 300,
      scenario: "baseline",
      datasetPath: GOLDEN_CASES,
      baselinePath: tempBaselinePath,
      contractPath: CONTRACT_JSON,
    });

    try {
      // Healthy initially
      expect((await fetch(`${handle.url}/healthz`)).status).toBe(200);
      const okMetrics = parsePrometheusExposition(
        await (await fetch(`${handle.url}/metrics`)).text(),
      );
      expect(
        okMetrics.samples.find((s) => s.name === "eval_gate_status")?.value,
      ).toBe(1);
      expect(
        okMetrics.samples.find((s) => s.name === "eval_cycle_error")?.value,
      ).toBe(0);

      // Inject baseline read failure
      await rm(tempBaselinePath);
      await expect(handle.runCycle()).rejects.toThrow();

      const errHealthRes = await fetch(`${handle.url}/healthz`);
      expect(errHealthRes.status).toBe(503);
      const errHealthJson = (await errHealthRes.json()) as {
        status: string;
        error: string | null;
        last_gate_pass: boolean | null;
      };
      expect(errHealthJson.status).toBe("error");
      expect(errHealthJson.error).toContain("Cannot read baseline file");
      expect(errHealthJson.last_gate_pass).toBe(false);

      const errMetrics = parsePrometheusExposition(
        await (await fetch(`${handle.url}/metrics`)).text(),
      );
      expect(
        errMetrics.samples.find((s) => s.name === "eval_gate_status")?.value,
      ).toBe(0);
      expect(
        errMetrics.samples.find((s) => s.name === "eval_cycle_error")?.value,
      ).toBe(1);

      // Restore baseline and verify recovery
      await copyFile(BASELINE_JSON, tempBaselinePath);
      await handle.runCycle();

      const recHealthRes = await fetch(`${handle.url}/healthz`);
      expect(recHealthRes.status).toBe(200);
      const recHealthJson = (await recHealthRes.json()) as {
        status: string;
        error: string | null;
        last_gate_pass: boolean | null;
      };
      expect(recHealthJson.status).toBe("ok");
      expect(recHealthJson.error).toBeNull();
      expect(recHealthJson.last_gate_pass).toBe(true);

      const recMetrics = parsePrometheusExposition(
        await (await fetch(`${handle.url}/metrics`)).text(),
      );
      expect(
        recMetrics.samples.find((s) => s.name === "eval_gate_status")?.value,
      ).toBe(1);
      expect(
        recMetrics.samples.find((s) => s.name === "eval_cycle_error")?.value,
      ).toBe(0);
    } finally {
      await handle.close();
    }

    // Startup failure must close the already-started mock server
    let closeSpy: ReturnType<typeof vi.fn> | undefined;
    const origStart = mockServerMod.startMockServer;
    const startSpy = vi
      .spyOn(mockServerMod, "startMockServer")
      .mockImplementation(async (opts) => {
        const inner = await origStart(opts);
        const origClose = inner.close;
        closeSpy = vi.fn(async () => origClose());
        return { ...inner, close: closeSpy as () => Promise<void> };
      });

    try {
      await expect(
        startEvalServer({
          port: 0,
          host: "127.0.0.1",
          intervalS: 300,
          datasetPath: GOLDEN_CASES,
          baselinePath: path.join(dir, "does-not-exist.json"),
          contractPath: CONTRACT_JSON,
        }),
      ).rejects.toThrow();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      startSpy.mockRestore();
    }
  });

  it("r2 #6: serve guards cycle preparation (mkdtemp) and cleanup failures, sets non-OK healthz/metrics, and allows subsequent cycles to run", async () => {
    const dir = await makeTempDir();
    let failFlushOnce = false;
    const origStart = mockServerMod.startMockServer;
    const startSpy = vi
      .spyOn(mockServerMod, "startMockServer")
      .mockImplementation(async (opts) => {
        const inner = await origStart(opts);
        const origFlush = inner.flushTraces;
        return {
          ...inner,
          flushTraces: async () => {
            if (failFlushOnce) {
              failFlushOnce = false;
              throw new Error("simulated flushTraces cleanup failure");
            }
            return origFlush();
          },
        };
      });

    const prevTmpDir = process.env.TMPDIR;
    const handle = await startEvalServer({
      port: 0,
      host: "127.0.0.1",
      intervalS: 300,
      scenario: "baseline",
      datasetPath: GOLDEN_CASES,
      baselinePath: BASELINE_JSON,
      contractPath: CONTRACT_JSON,
    });

    try {
      // Healthy cycle 1
      const okHealth1 = await fetch(`${handle.url}/healthz`);
      expect(okHealth1.status).toBe(200);
      const okJson1 = (await okHealth1.json()) as {
        status: string;
        cycles: number;
        last_gate_pass: boolean;
      };
      expect(okJson1.status).toBe("ok");
      expect(okJson1.cycles).toBe(1);
      expect(okJson1.last_gate_pass).toBe(true);

      // Codex probe: inject mkdtemp failure by pointing TMPDIR to a non-existent directory
      process.env.TMPDIR = path.join(dir, "missing-tmpdir", "nested");
      try {
        await expect(handle.runCycle()).rejects.toThrow();
      } finally {
        if (prevTmpDir === undefined) {
          delete process.env.TMPDIR;
        } else {
          process.env.TMPDIR = prevTmpDir;
        }
      }

      const errHealth = await fetch(`${handle.url}/healthz`);
      expect(errHealth.status).toBe(503);
      const errJson = (await errHealth.json()) as {
        status: string;
        error: string | null;
        last_gate_pass: boolean | null;
      };
      expect(errJson.status).toBe("error");
      expect(errJson.error).toBeTruthy();
      expect(errJson.last_gate_pass).toBe(false);

      const errMetrics = parsePrometheusExposition(
        await (await fetch(`${handle.url}/metrics`)).text(),
      );
      expect(
        errMetrics.samples.find((s) => s.name === "eval_gate_status")?.value,
      ).toBe(0);
      expect(
        errMetrics.samples.find((s) => s.name === "eval_cycle_error")?.value,
      ).toBe(1);

      // Next cycle MUST run and recover (running was reset unconditionally)
      await handle.runCycle();
      const recHealth = await fetch(`${handle.url}/healthz`);
      expect(recHealth.status).toBe(200);
      const recJson = (await recHealth.json()) as {
        status: string;
        error: string | null;
        cycles: number;
        last_gate_pass: boolean | null;
      };
      expect(recJson.status).toBe("ok");
      expect(recJson.error).toBeNull();
      expect(recJson.cycles).toBe(2);
      expect(recJson.last_gate_pass).toBe(true);

      const recMetrics = parsePrometheusExposition(
        await (await fetch(`${handle.url}/metrics`)).text(),
      );
      expect(
        recMetrics.samples.find((s) => s.name === "eval_gate_status")?.value,
      ).toBe(1);
      expect(
        recMetrics.samples.find((s) => s.name === "eval_cycle_error")?.value,
      ).toBe(0);

      // Cleanup failure (flushTraces throws) must not prevent running reset or next cycle
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      failFlushOnce = true;
      await handle.runCycle();
      await handle.runCycle();
      const afterCleanupJson = (await (
        await fetch(`${handle.url}/healthz`)
      ).json()) as { cycles: number; status: string };
      expect(afterCleanupJson.status).toBe("ok");
      expect(afterCleanupJson.cycles).toBe(4);
    } finally {
      if (prevTmpDir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = prevTmpDir;
      }
      startSpy.mockRestore();
      vi.restoreAllMocks();
      await handle.close();
    }
  });
});
