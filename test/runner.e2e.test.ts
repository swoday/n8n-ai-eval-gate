import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadCases, loadOutputs } from "../src/dataset.js";
import { startMockServer } from "../src/providers/mockServer.js";
import { gradeDataset } from "../src/report.js";
import { runEval } from "../src/runner.js";
import type { RunOutputLine } from "../src/types.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURE_CASES = path.join(ROOT, "test", "fixtures", "cases.jsonl");

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "n8n-eval-e2e-"));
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

describe("runner + mock server end-to-end", () => {
  it("runs all 12 fixture cases against baseline mock and grades 100% pass", async () => {
    const dir = await makeTempDir();
    const srv = await startMockServer({ port: 0, scenario: "baseline" });
    try {
      const summary = await runEval({
        casesPath: FIXTURE_CASES,
        endpoint: srv.endpoint,
        outDir: dir,
        concurrency: 2,
      });

      expect(summary.cases).toBe(12);
      expect(summary.succeeded).toBe(12);
      expect(summary.errors).toBe(0);
      expect(summary.circuit_opened).toBe(false);
      expect(summary.tokens.total).toBeGreaterThan(0);
      expect(summary.cost_usd).toBeGreaterThan(0);
      expect(summary.pricing_note).toContain("mock");

      const report = gradeDataset(
        await loadCases(FIXTURE_CASES),
        await loadOutputs(path.join(dir, "outputs.jsonl")),
      );
      expect(report.summary.passed).toBe(12);
      expect(report.summary.pass_rate).toBe(1);
    } finally {
      await srv.close();
    }
  });

  it("detects prompt-regression when grading outputs from regression scenario", async () => {
    const dir = await makeTempDir();
    const srv = await startMockServer({
      port: 0,
      scenario: "prompt-regression",
    });
    try {
      await runEval({
        casesPath: FIXTURE_CASES,
        endpoint: srv.endpoint,
        outDir: dir,
      });

      const report = gradeDataset(
        await loadCases(FIXTURE_CASES),
        await loadOutputs(path.join(dir, "outputs.jsonl")),
      );
      expect(report.summary.failed).toBe(3);
      expect(report.summary.pass_rate).toBeLessThan(1);
    } finally {
      await srv.close();
    }
  });

  it("retries 5xx up to maxRetries, skips retry on 400, and trips circuit breaker after 5 consecutive failures", async () => {
    const dir = await makeTempDir();
    const casesPath = path.join(dir, "cases.jsonl");
    const lines = Array.from({ length: 8 }, (_, i) =>
      JSON.stringify({
        id: `c${i + 1}`,
        input: `case ${i + 1}`,
        graders: [{ type: "contains", value: "ok" }],
      }),
    ).join("\n");
    await writeFile(casesPath, `${lines}\n`);

    const callsByCase = new Map<string, number>();

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          case_id: string;
        };
        const count = (callsByCase.get(body.case_id) ?? 0) + 1;
        callsByCase.set(body.case_id, count);

        if (body.case_id === "c1") {
          // 503 twice, then 200 on 3rd attempt (2 retries)
          if (count <= 2) {
            res.writeHead(503, { "content-type": "application/json" });
            res.end('{"error":"busy"}');
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"output":"ok","usage":{"input_tokens":4,"output_tokens":2},"model":"mock-support-v1"}');
          return;
        }

        if (body.case_id === "c2") {
          // 400 must not be retried
          res.writeHead(400, { "content-type": "application/json" });
          res.end('{"error":"bad_request"}');
          return;
        }

        // c3..c6 always 503 -> retried maxRetries=2 (3 calls each), then c6 is 5th consecutive failure -> circuit opens!
        res.writeHead(503, { "content-type": "application/json" });
        res.end('{"error":"down"}');
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (server.address() as AddressInfo).port;

    try {
      const summary = await runEval({
        casesPath,
        endpoint: `http://127.0.0.1:${port}/v1/respond`,
        outDir: path.join(dir, "out"),
        concurrency: 1,
        maxRetries: 2,
        baseBackoffMs: 10,
        maxBackoffMs: 20,
        circuitBreakerThreshold: 5,
      });

      expect(summary.succeeded).toBe(1);
      expect(summary.errors).toBe(7);
      expect(summary.circuit_opened).toBe(true);

      // c1 took 3 attempts (2 retries), c2 took 1 attempt (no retry on 400), c3..c6 took 3 each
      expect(callsByCase.get("c1")).toBe(3);
      expect(callsByCase.get("c2")).toBe(1);
      expect(callsByCase.get("c6")).toBe(3);
      // c7 and c8 must never have been called
      expect(callsByCase.get("c7")).toBeUndefined();
      expect(callsByCase.get("c8")).toBeUndefined();

      const outputsRaw = await readFile(
        path.join(dir, "out", "outputs.jsonl"),
        "utf8",
      );
      const outputLines = outputsRaw
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as RunOutputLine);

      expect(outputLines[0].error).toBeNull();
      expect(outputLines[1].error).toBe("http_400");
      expect(outputLines[6].error).toBe("circuit_open");
      expect(outputLines[7].error).toBe("circuit_open");
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("enforces per-case timeout and records empty output on timeout", async () => {
    const dir = await makeTempDir();
    const casesPath = path.join(dir, "slow-case.jsonl");
    await writeFile(
      casesPath,
      '{"id":"t1","input":"hello","graders":[{"type":"contains","value":"hello"}]}\n',
    );

    const srv = await startMockServer({
      port: 0,
      scenario: "slow",
      slowDelayMs: 250,
    });
    try {
      const summary = await runEval({
        casesPath,
        endpoint: srv.endpoint,
        outDir: path.join(dir, "out"),
        timeoutMs: 50,
        maxRetries: 1,
        baseBackoffMs: 5,
      });

      expect(summary.errors).toBe(1);
      const line = JSON.parse(
        (await readFile(path.join(dir, "out", "outputs.jsonl"), "utf8")).trim(),
      ) as RunOutputLine;
      expect(line.output).toBe("");
      expect(line.error).toContain("timeout_50ms");
    } finally {
      await srv.close();
    }
  });
});
