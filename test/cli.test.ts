import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const TSX_BIN = path.join(ROOT, "node_modules", ".bin", "tsx");
const CLI_PATH = path.join(ROOT, "src", "cli.ts");
const FIXTURES = path.join(ROOT, "test", "fixtures");

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "n8n-eval-cli-"));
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

describe("CLI exit codes and usage", () => {
  it("prints help and exits 0", async () => {
    const res = await runCli(["--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("eval-runner grade");
    expect(res.stdout).toContain("mock-provider");
  });

  it("exits 0 on passing grade and writes report JSON", async () => {
    const dir = await makeTempDir();
    const outPath = path.join(dir, "report.json");
    const res = await runCli([
      "grade",
      "--cases",
      path.join(FIXTURES, "cases.jsonl"),
      "--outputs",
      path.join(FIXTURES, "outputs-pass.jsonl"),
      "--out",
      outPath,
    ]);

    expect(res.code).toBe(0);
    const report = JSON.parse(await readFile(outPath, "utf8")) as {
      summary: { total: number; passed: number; pass_rate: number };
    };
    expect(report.summary.total).toBe(12);
    expect(report.summary.passed).toBe(12);
    expect(report.summary.pass_rate).toBe(1);
  });

  it("exits 1 when pass_rate is below --min-pass-rate, and 0 when threshold allows it", async () => {
    const dir = await makeTempDir();
    const outFail = path.join(dir, "report-fail.json");
    const resFail = await runCli([
      "grade",
      "--cases",
      path.join(FIXTURES, "cases.jsonl"),
      "--outputs",
      path.join(FIXTURES, "outputs-fail.jsonl"),
      "--out",
      outFail,
    ]);
    expect(resFail.code).toBe(1);

    const report = JSON.parse(await readFile(outFail, "utf8")) as {
      summary: {
        total: number;
        passed: number;
        failed: number;
        malformed_output_lines: number;
        unknown_output_ids: string[];
      };
    };
    expect(report.summary.total).toBe(12);
    expect(report.summary.failed).toBe(3);
    expect(report.summary.malformed_output_lines).toBe(1);
    expect(report.summary.unknown_output_ids).toEqual(["extra-unknown-id"]);

    const outRelaxed = path.join(dir, "report-relaxed.json");
    const resRelaxed = await runCli([
      "grade",
      "--cases",
      path.join(FIXTURES, "cases.jsonl"),
      "--outputs",
      path.join(FIXTURES, "outputs-fail.jsonl"),
      "--out",
      outRelaxed,
      "--min-pass-rate",
      "0.5",
    ]);
    expect(resRelaxed.code).toBe(0);
  });

  it("exits 2 on missing file, invalid flags, or bad cases dataset", async () => {
    const dir = await makeTempDir();
    const badCases = path.join(dir, "bad-cases.jsonl");
    await writeFile(badCases, '{"id":"dup","graders":[{"type":"contains","value":"a"}]}\n{"id":"dup","graders":[{"type":"contains","value":"b"}]}\n');

    const missing = await runCli([
      "grade",
      "--cases",
      path.join(dir, "nope.jsonl"),
      "--outputs",
      path.join(FIXTURES, "outputs-pass.jsonl"),
      "--out",
      path.join(dir, "r.json"),
    ]);
    expect(missing.code).toBe(2);

    const dupRes = await runCli([
      "grade",
      "--cases",
      badCases,
      "--outputs",
      path.join(FIXTURES, "outputs-pass.jsonl"),
      "--out",
      path.join(dir, "r2.json"),
    ]);
    expect(dupRes.code).toBe(2);

    const badCmd = await runCli(["unknown-cmd"]);
    expect(badCmd.code).toBe(2);
  });
});
