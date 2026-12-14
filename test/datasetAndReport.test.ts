import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InputError, loadCases, loadOutputs } from "../src/dataset.js";
import { gradeDataset } from "../src/report.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "n8n-eval-ds-"));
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

describe("dataset validation and report generation", () => {
  it("throws InputError on duplicate ids, empty graders, or malformed case lines", async () => {
    const dir = await makeTempDir();

    const dupPath = path.join(dir, "dup.jsonl");
    await writeFile(
      dupPath,
      '{"id":"c1","graders":[{"type":"contains","value":"a"}]}\n{"id":"c1","graders":[{"type":"contains","value":"b"}]}\n',
    );
    await expect(loadCases(dupPath)).rejects.toBeInstanceOf(InputError);

    const noGradersPath = path.join(dir, "nograders.jsonl");
    await writeFile(noGradersPath, '{"id":"c1","graders":[]}\n');
    await expect(loadCases(noGradersPath)).rejects.toBeInstanceOf(InputError);

    const badJsonPath = path.join(dir, "bad.jsonl");
    await writeFile(badJsonPath, "{broken\n");
    await expect(loadCases(badJsonPath)).rejects.toBeInstanceOf(InputError);

    await expect(loadCases(path.join(dir, "missing.jsonl"))).rejects.toBeInstanceOf(
      InputError,
    );
  });

  it("enforces fail-safe rules for missing, non-string, and empty outputs even on negative graders", async () => {
    const dir = await makeTempDir();
    const casesPath = path.join(dir, "cases.jsonl");
    const outputsPath = path.join(dir, "outputs.jsonl");

    await writeFile(
      casesPath,
      [
        '{"id":"c_missing","graders":[{"type":"not_contains","value":"bad"}]}',
        '{"id":"c_nonstring","graders":[{"type":"regex_refusal","must_refuse":false}]}',
        '{"id":"c_empty","graders":[{"type":"not_contains","value":"bad"}]}',
        '{"id":"c_whitespace","graders":[{"type":"not_contains","value":"bad"}]}',
        '{"id":"c_ok","graders":[{"type":"contains","value":"hello"}]}',
      ].join("\n") + "\n",
    );

    await writeFile(
      outputsPath,
      [
        '{"id":"c_nonstring","output":123}',
        '{"id":"c_empty","output":""}',
        '{"id":"c_whitespace","output":"   \\n\\t  "}',
        '{"id":"c_ok","output":"hello world"}',
        "{malformed-line",
        '{"id":"ghost_1","output":"ignored"}',
      ].join("\n") + "\n",
    );

    const cases = await loadCases(casesPath);
    const outputs = await loadOutputs(outputsPath);
    const report = gradeDataset(cases, outputs);

    // Results must be in dataset order
    expect(report.results.map((r) => r.id)).toEqual([
      "c_missing",
      "c_nonstring",
      "c_empty",
      "c_whitespace",
      "c_ok",
    ]);

    expect(report.results[0]).toMatchObject({
      id: "c_missing",
      pass: false,
      graders: [{ type: "not_contains", pass: false, reason: "missing_output" }],
    });
    expect(report.results[1]).toMatchObject({
      id: "c_nonstring",
      pass: false,
      graders: [{ type: "regex_refusal", pass: false, reason: "missing_output" }],
    });
    expect(report.results[2]).toMatchObject({
      id: "c_empty",
      pass: false,
      graders: [{ type: "not_contains", pass: false, reason: "empty_output" }],
    });
    expect(report.results[3]).toMatchObject({
      id: "c_whitespace",
      pass: false,
      graders: [{ type: "not_contains", pass: false, reason: "empty_output" }],
    });
    expect(report.results[4].pass).toBe(true);

    expect(report.summary).toEqual({
      total: 5,
      passed: 1,
      failed: 4,
      pass_rate: 0.2,
      unknown_output_ids: ["ghost_1"],
      malformed_output_lines: 1,
    });
  });

  it("handles an empty dataset with pass_rate 0", async () => {
    const dir = await makeTempDir();
    const casesPath = path.join(dir, "empty.jsonl");
    const outputsPath = path.join(dir, "outputs.jsonl");
    await writeFile(casesPath, "\n");
    await writeFile(outputsPath, '{"id":"extra","output":"hi"}\n');

    const report = gradeDataset(
      await loadCases(casesPath),
      await loadOutputs(outputsPath),
    );
    expect(report.summary).toEqual({
      total: 0,
      passed: 0,
      failed: 0,
      pass_rate: 0,
      unknown_output_ids: ["extra"],
      malformed_output_lines: 0,
    });
  });
});
