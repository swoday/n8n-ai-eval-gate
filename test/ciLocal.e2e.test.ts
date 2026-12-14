import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GateBaseline } from "../src/gate/index.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

async function makeWideLatencyBaseline(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "n8n-eval-cilocal-"));
  tempDirs.push(dir);
  const raw = await readFile(path.join(ROOT, "baseline", "baseline.json"), "utf8");
  const baseline = JSON.parse(raw) as GateBaseline;
  // Isolate functional pass/fail e2e from host scheduling noise; threshold math is tested in test/gate.test.ts
  baseline.thresholds.p95_latency_floor_ms = 5000;
  baseline.thresholds.max_p95_latency_abs_ms = 5000;
  const outPath = path.join(dir, "baseline-wide-latency.json");
  await writeFile(outPath, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  return outPath;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function runCiLocal(
  scenario: string,
  baselinePath: string,
): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn("./scripts/ci-local.sh", [], {
      cwd: ROOT,
      env: {
        ...process.env,
        SKIP_CHECKS: "1",
        USE_TSX: "1",
        SCENARIO: scenario,
        BASELINE: baselinePath,
      },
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

describe("scripts/ci-local.sh end-to-end", () => {
  it("passes with exit code 0 and Overall Gate: PASS on baseline scenario", async () => {
    const baselinePath = await makeWideLatencyBaseline();
    const res = await runCiLocal("baseline", baselinePath);
    expect(res.code, `ci-local output:\n${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stdout).toContain("Overall Gate: PASS");
  }, 60_000);

  it("fails with exit code 1 and lists flipped refusal case IDs (g11, g12, g13, g14) on prompt-regression scenario", async () => {
    const baselinePath = await makeWideLatencyBaseline();
    const res = await runCiLocal("prompt-regression", baselinePath);
    expect(res.code, `ci-local output:\n${res.stdout}\n${res.stderr}`).toBe(1);
    expect(res.stdout).toContain("Overall Gate: FAIL");
    for (const id of ["g11", "g12", "g13", "g14"]) {
      expect(res.stdout).toContain(id);
    }
  }, 60_000);
});
