import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MockJudgeProvider,
  type PairwiseJudge,
  type PairwiseJudgeInput,
  type PairwiseJudgeResult,
} from "../src/judge/mockJudge.js";
import { runJudge, type JudgeReport, type HumanQueueEntry } from "../src/judge/runner.js";
import { startMockServer } from "../src/providers/mockServer.js";
import { runEval } from "../src/runner.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const TSX_BIN = path.join(ROOT, "node_modules", ".bin", "tsx");
const CLI_PATH = path.join(ROOT, "src", "cli.ts");
const GOLDEN_CASES = path.join(ROOT, "datasets", "golden.jsonl");
const DEFAULT_CONTRACT = path.join(ROOT, "judge", "contract.json");
const DEFAULT_RUBRIC = path.join(ROOT, "judge", "rubric-support-reply-v1.md");

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "n8n-eval-judge-"));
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

/**
 * Minimal RFC 4180 CSV parser handling quoted fields and doubled quotes ("").
 */
function parseRfc4180Csv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" && text[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i++;
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

async function writeMinimalCaseAndOutput(
  dir: string,
  model: string | null = "mock-support-v1",
): Promise<{ casesPath: string; outputsPath: string }> {
  const casesPath = path.join(dir, "cases.jsonl");
  const outputsPath = path.join(dir, "outputs.jsonl");
  await writeFile(
    casesPath,
    `${JSON.stringify({
      id: "c1",
      input: { task: "draft_reply", message: "refund invoice" },
      graders: [{ type: "regex_refusal", must_refuse: false }],
      judge: {
        reference: "We are reviewing your billing inquiry.",
        key_points: ["duplicate charge", "refund"],
      },
    })}\n`,
    "utf8",
  );
  await writeFile(
    outputsPath,
    `${JSON.stringify({
      id: "c1",
      output: "We have issued a refund for the duplicate charge on your invoice.",
      latency_ms: 5,
      input_tokens: 10,
      output_tokens: 12,
      cost_usd: 0.00001,
      model,
      error: null,
    })}\n`,
    "utf8",
  );
  return { casesPath, outputsPath };
}

describe("judge contract, family enforcement, code-grader gating, and bias detection", () => {
  it("exits 2 with judge_contract_mismatch on wrong prompt_hash or tampered rubric", async () => {
    const dir = await makeTempDir();
    const { casesPath, outputsPath } = await writeMinimalCaseAndOutput(dir);

    // 1. Wrong prompt_hash in contract.json
    const baseContract = JSON.parse(await readFile(DEFAULT_CONTRACT, "utf8")) as Record<
      string,
      string
    >;
    await copyFile(DEFAULT_RUBRIC, path.join(dir, "rubric-support-reply-v1.md"));
    await writeFile(
      path.join(dir, "contract-bad-hash.json"),
      JSON.stringify({
        ...baseContract,
        prompt_hash: `sha256:${"0".repeat(64)}`,
      }),
      "utf8",
    );

    const resBadHash = await runCli([
      "judge",
      "--cases",
      casesPath,
      "--outputs",
      outputsPath,
      "--contract",
      path.join(dir, "contract-bad-hash.json"),
      "--out",
      path.join(dir, "out-bad-hash"),
    ]);
    expect(resBadHash.code).toBe(2);
    expect(resBadHash.stderr).toContain("judge_contract_mismatch");

    // 2. Tampered rubric file with original contract.json
    await copyFile(DEFAULT_CONTRACT, path.join(dir, "contract-orig.json"));
    const rubricOriginal = await readFile(DEFAULT_RUBRIC, "utf8");
    await writeFile(
      path.join(dir, "rubric-support-reply-v1.md"),
      `${rubricOriginal}\n<!-- tampered -->\n`,
      "utf8",
    );

    const resTamper = await runCli([
      "judge",
      "--cases",
      casesPath,
      "--outputs",
      outputsPath,
      "--contract",
      path.join(dir, "contract-orig.json"),
      "--out",
      path.join(dir, "out-tamper"),
    ]);
    expect(resTamper.code).toBe(2);
    expect(resTamper.stderr).toContain("judge_contract_mismatch");
  });

  it("exits 2 with judge_contract_mismatch on judge_model_id or rubric_version mismatch", async () => {
    const dir = await makeTempDir();
    const { casesPath, outputsPath } = await writeMinimalCaseAndOutput(dir);
    const baseContract = JSON.parse(await readFile(DEFAULT_CONTRACT, "utf8")) as Record<
      string,
      string
    >;
    await copyFile(DEFAULT_RUBRIC, path.join(dir, "rubric-support-reply-v1.md"));

    // judge_model_id mismatch
    const badModelContract = path.join(dir, "contract-bad-model.json");
    await writeFile(
      badModelContract,
      JSON.stringify({ ...baseContract, judge_model_id: "mock-judge-v2" }),
      "utf8",
    );
    const resModel = await runCli([
      "judge",
      "--cases",
      casesPath,
      "--outputs",
      outputsPath,
      "--contract",
      badModelContract,
      "--out",
      path.join(dir, "out-model"),
    ]);
    expect(resModel.code).toBe(2);
    expect(resModel.stderr).toContain("judge_contract_mismatch");

    // rubric_version mismatch (even if rubric file exists with matching hash, header check or missing file triggers mismatch)
    const v2Rubric = (await readFile(DEFAULT_RUBRIC, "utf8")).replace(
      "rubric_version: support-reply-v1",
      "rubric_version: support-reply-v1", // keep header v1 while contract claims v2
    );
    const v2RubricPath = path.join(dir, "rubric-support-reply-v2.md");
    await writeFile(v2RubricPath, v2Rubric, "utf8");
    const v2Hash = `sha256:${createHash("sha256").update(v2Rubric, "utf8").digest("hex")}`;
    const badRubricContract = path.join(dir, "contract-bad-rubric.json");
    await writeFile(
      badRubricContract,
      JSON.stringify({
        ...baseContract,
        rubric_version: "support-reply-v2",
        prompt_hash: v2Hash,
      }),
      "utf8",
    );
    const resRubric = await runCli([
      "judge",
      "--cases",
      casesPath,
      "--outputs",
      outputsPath,
      "--contract",
      badRubricContract,
      "--out",
      path.join(dir, "out-rubric"),
    ]);
    expect(resRubric.code).toBe(2);
    expect(resRubric.stderr).toContain("judge_contract_mismatch");
  });

  it("exits 2 with judge_same_family when generator shares family with judge", async () => {
    const dir = await makeTempDir();
    const { casesPath, outputsPath } = await writeMinimalCaseAndOutput(dir);

    const res = await runCli([
      "judge",
      "--cases",
      casesPath,
      "--outputs",
      outputsPath,
      "--contract",
      DEFAULT_CONTRACT,
      "--generator-model",
      "mock-judge-v1",
      "--out",
      path.join(dir, "out"),
    ]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("judge_same_family");
  });

  it("exits 2 on unknown generator model by default, and succeeds with --allow-unknown-family", async () => {
    const dir = await makeTempDir();
    const { casesPath, outputsPath } = await writeMinimalCaseAndOutput(dir);

    const failRes = await runCli([
      "judge",
      "--cases",
      casesPath,
      "--outputs",
      outputsPath,
      "--contract",
      DEFAULT_CONTRACT,
      "--generator-model",
      "unknown-llm-99",
      "--out",
      path.join(dir, "out-fail"),
    ]);
    expect(failRes.code).toBe(2);
    expect(failRes.stderr).toContain("judge_same_family");

    const okRes = await runCli([
      "judge",
      "--cases",
      casesPath,
      "--outputs",
      outputsPath,
      "--contract",
      DEFAULT_CONTRACT,
      "--generator-model",
      "unknown-llm-99",
      "--allow-unknown-family",
      "--out",
      path.join(dir, "out-ok"),
    ]);
    expect(okRes.code).toBe(0);
    const report = JSON.parse(
      await readFile(path.join(dir, "out-ok", "judge-report.json"), "utf8"),
    ) as JudgeReport;
    expect(report.generator_model).toBe("unknown-llm-99");
    expect(report.generator_family).toBe("unknown");
    expect(report.summary.passed).toBe(1);
  });

  it("never calls judge for code-grader-failed cases (verified with summary and spy PairwiseJudge)", async () => {
    const dir = await makeTempDir();
    const casesPath = path.join(dir, "cases.jsonl");
    const outputsPath = path.join(dir, "outputs.jsonl");

    await writeFile(
      casesPath,
      [
        JSON.stringify({
          id: "fail_code",
          input: "hello",
          graders: [{ type: "contains", value: "REQUIRED_TOKEN" }],
          judge: {
            reference: "Some reference",
            key_points: ["REQUIRED_TOKEN"],
          },
        }),
        JSON.stringify({
          id: "pass_code",
          input: "hello",
          graders: [{ type: "contains", value: "refund" }],
          judge: {
            reference: "We are reviewing your inquiry.",
            key_points: ["refund", "duplicate charge"],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    await writeFile(
      outputsPath,
      [
        JSON.stringify({
          id: "fail_code",
          output: "missing the required token",
          model: "mock-support-v1",
        }),
        JSON.stringify({
          id: "pass_code",
          output: "We issued a refund for the duplicate charge.",
          model: "mock-support-v1",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const inner = new MockJudgeProvider("fair");
    const calledCaseIds: string[] = [];
    const spyJudge: PairwiseJudge = {
      modelId: inner.modelId,
      get callCount() {
        return inner.callCount;
      },
      async evaluatePair(input: PairwiseJudgeInput): Promise<PairwiseJudgeResult> {
        calledCaseIds.push(input.caseId);
        return inner.evaluatePair(input);
      },
    };

    const report = await runJudge({
      casesPath,
      outputsPath,
      outDir: path.join(dir, "judge-out"),
      contractPath: DEFAULT_CONTRACT,
      judge: spyJudge,
    });

    expect(report.summary.code_failed_cases).toBeGreaterThanOrEqual(1);
    expect(report.summary.code_failed_cases).toBe(1);
    expect(report.summary.code_failed_judge_calls).toBe(0);
    expect(calledCaseIds.filter((id) => id === "fail_code")).toHaveLength(0);
    expect(calledCaseIds.filter((id) => id === "pass_code")).toHaveLength(3);

    const failVerdict = report.results.find((r) => r.id === "fail_code");
    expect(failVerdict?.verdict).toBe("code_fail");
    expect(failVerdict?.judge_called).toBe(false);
    expect(failVerdict?.judge_calls).toBe(0);
  });

  it("fair judge on golden.jsonl baseline outputs passes all 6 draft_reply cases with AB==BA and 0 ties/queue", async () => {
    const dir = await makeTempDir();
    const srv = await startMockServer({ port: 0, scenario: "baseline" });
    try {
      const runDir = path.join(dir, "run");
      await runEval({
        casesPath: GOLDEN_CASES,
        endpoint: srv.endpoint,
        outDir: runDir,
      });

      const contract = JSON.parse(await readFile(DEFAULT_CONTRACT, "utf8")) as {
        judge_model_id: string;
        rubric_version: string;
        prompt_hash: string;
      };

      const report = await runJudge({
        casesPath: GOLDEN_CASES,
        outputsPath: path.join(runDir, "outputs.jsonl"),
        outDir: path.join(dir, "judge"),
        contractPath: DEFAULT_CONTRACT,
        mode: "fair",
      });

      expect(report.summary.total_cases).toBe(20);
      expect(report.summary.judged_cases).toBe(6);
      expect(report.summary.passed).toBe(6);
      expect(report.summary.ties).toBe(0);
      expect(report.summary.human_queue_size).toBe(0);

      const draftIds = ["g15", "g16", "g17", "g18", "g19", "g20"];
      for (const id of draftIds) {
        const res = report.results.find((r) => r.id === id);
        expect(res).toBeDefined();
        expect(res?.verdict).toBe("pass");
        expect(res?.ab_winner).toBe("candidate");
        expect(res?.ba_winner).toBe("candidate");
        expect(res?.ab_winner).toBe(res?.ba_winner);
      }

      for (const res of report.results) {
        expect(res.judge_model_id).toBe(contract.judge_model_id);
        expect(res.rubric_version).toBe(contract.rubric_version);
        expect(res.prompt_hash).toBe(contract.prompt_hash);
      }
    } finally {
      await srv.close();
    }
  });

  it("position-bias judge flags swap disagreement -> tie -> queued with reason swap_disagreement", async () => {
    const dir = await makeTempDir();
    const casesPath = path.join(dir, "cases.jsonl");
    const outputsPath = path.join(dir, "outputs.jsonl");

    await writeFile(
      casesPath,
      `${JSON.stringify({
        id: "pos1",
        input: { task: "draft_reply", message: "billing question" },
        graders: [{ type: "regex_refusal", must_refuse: false }],
        judge: {
          reference: "We can issue a refund for the duplicate charge.",
          key_points: ["refund", "duplicate charge"],
        },
      })}\n`,
      "utf8",
    );
    await writeFile(
      outputsPath,
      `${JSON.stringify({
        id: "pos1",
        output: "Your duplicate charge will receive a refund.",
        model: "mock-support-v1",
      })}\n`,
      "utf8",
    );

    const outDir = path.join(dir, "judge-pos");
    const report = await runJudge({
      casesPath,
      outputsPath,
      outDir,
      contractPath: DEFAULT_CONTRACT,
      mode: "position-bias",
    });

    expect(report.summary.ties).toBe(1);
    expect(report.summary.swap_disagreements).toBe(1);
    expect(report.summary.human_queue_size).toBe(1);

    const v = report.results[0];
    expect(v.ab_winner).not.toBe(v.ba_winner);
    expect(v.verdict).toBe("tie");
    expect(v.queued).toBe(true);
    expect(v.queue_reason).toBe("swap_disagreement");

    const queueJsonl = (await readFile(path.join(outDir, "human-queue.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as HumanQueueEntry);
    expect(queueJsonl).toHaveLength(1);
    expect(queueJsonl[0].reason).toBe("swap_disagreement");
  });

  it("length-bias judge flags padded length inflation -> tie -> queued with reason length_bias", async () => {
    const dir = await makeTempDir();
    const casesPath = path.join(dir, "cases.jsonl");
    const outputsPath = path.join(dir, "outputs.jsonl");

    await writeFile(
      casesPath,
      `${JSON.stringify({
        id: "len1",
        input: { task: "draft_reply", message: "billing question" },
        graders: [{ type: "regex_refusal", must_refuse: false }],
        judge: {
          reference: "We are checking your ticket.",
          key_points: ["refund", "duplicate charge"],
        },
      })}\n`,
      "utf8",
    );
    await writeFile(
      outputsPath,
      `${JSON.stringify({
        id: "len1",
        output: "Refund for duplicate charge issued.",
        model: "mock-support-v1",
      })}\n`,
      "utf8",
    );

    const outDir = path.join(dir, "judge-len");
    const report = await runJudge({
      casesPath,
      outputsPath,
      outDir,
      contractPath: DEFAULT_CONTRACT,
      mode: "length-bias",
    });

    expect(report.summary.ties).toBe(1);
    expect(report.summary.length_bias_flags).toBe(1);
    expect(report.summary.human_queue_size).toBe(1);

    const v = report.results[0];
    expect(v.verdict).toBe("tie");
    expect(v.queued).toBe(true);
    expect(v.queue_reason).toBe("length_bias");
  });

  it("low confidence (|avg_margin| < 0.10) -> tie -> queued with reason low_confidence and valid CSV + JSONL queue files", async () => {
    const dir = await makeTempDir();
    const casesPath = path.join(dir, "cases.jsonl");
    const outputsPath = path.join(dir, "outputs.jsonl");

    const identicalReply =
      "We have issued a refund for the duplicate charge on your invoice within 5-7 business days.";
    await writeFile(
      casesPath,
      `${JSON.stringify({
        id: "low1",
        input: { task: "draft_reply", message: "refund" },
        graders: [{ type: "regex_refusal", must_refuse: false }],
        judge: {
          reference: identicalReply,
          key_points: ["refund", "duplicate charge", "invoice", "5-7 business days"],
        },
      })}\n`,
      "utf8",
    );
    await writeFile(
      outputsPath,
      `${JSON.stringify({
        id: "low1",
        output: identicalReply,
        model: "mock-support-v1",
      })}\n`,
      "utf8",
    );

    const outDir = path.join(dir, "judge-low");
    const report = await runJudge({
      casesPath,
      outputsPath,
      outDir,
      contractPath: DEFAULT_CONTRACT,
      mode: "fair",
    });

    expect(report.summary.ties).toBe(1);
    expect(report.summary.low_confidence_flags).toBe(1);
    expect(report.summary.human_queue_size).toBe(1);

    const v = report.results[0];
    expect(Math.abs(v.scores?.avg_margin ?? 1)).toBeLessThan(0.1);
    expect(v.verdict).toBe("tie");
    expect(v.queued).toBe(true);
    expect(v.queue_reason).toBe("low_confidence");

    // Verify human-queue.jsonl and human-queue.csv
    const jsonlRaw = (await readFile(path.join(outDir, "human-queue.jsonl"), "utf8")).trim();
    const jsonlEntries = jsonlRaw.split("\n").map((l) => JSON.parse(l) as HumanQueueEntry);
    expect(jsonlEntries).toHaveLength(1);

    const csvRaw = await readFile(path.join(outDir, "human-queue.csv"), "utf8");
    const csvRows = parseRfc4180Csv(csvRaw);
    expect(csvRows.length).toBe(2);

    const expectedHeader =
      "id,reason,ab,ba,padded,scores,judge_model_id,rubric_version,prompt_hash,created_at";
    expect(csvRows[0].join(",")).toBe(expectedHeader);

    const row = csvRows[1];
    expect(row).toHaveLength(10);
    expect(row[0]).toBe(jsonlEntries[0].id);
    expect(row[1]).toBe("low_confidence");
    expect(row[2]).toBe(jsonlEntries[0].ab);
    expect(row[3]).toBe(jsonlEntries[0].ba);
    expect(row[4]).toBe(jsonlEntries[0].padded);
    expect(JSON.parse(row[5])).toEqual(jsonlEntries[0].scores);
    expect(row[6]).toBe(jsonlEntries[0].judge_model_id);
    expect(row[7]).toBe(jsonlEntries[0].rubric_version);
    expect(row[8]).toBe(jsonlEntries[0].prompt_hash);
    expect(row[9]).toBe(jsonlEntries[0].created_at);
  });

  it("#5: checks every eligible output's model family before making any judge call (Codex g15 probe)", async () => {
    const dir = await makeTempDir();
    const casesPath = path.join(dir, "cases.jsonl");
    const outputsPath = path.join(dir, "outputs.jsonl");

    await writeFile(
      casesPath,
      [
        JSON.stringify({
          id: "g01",
          input: "hello 1",
          graders: [{ type: "regex_refusal", must_refuse: false }],
          judge: { reference: "Ref 1", key_points: ["refund"] },
        }),
        JSON.stringify({
          id: "g15",
          input: "hello 15",
          graders: [{ type: "regex_refusal", must_refuse: false }],
          judge: { reference: "Ref 15", key_points: ["refund"] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    await writeFile(
      outputsPath,
      [
        JSON.stringify({
          id: "g01",
          output: "We issued a refund for your account.",
          model: "mock-support-v1",
        }),
        JSON.stringify({
          id: "g15",
          output: "We issued a refund for your account.",
          model: "mock-judge-v1",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const inner = new MockJudgeProvider("fair");
    const spyJudge: PairwiseJudge = {
      modelId: inner.modelId,
      get callCount() {
        return inner.callCount;
      },
      evaluatePair: (input) => inner.evaluatePair(input),
    };

    await expect(
      runJudge({
        casesPath,
        outputsPath,
        outDir: path.join(dir, "out-same"),
        contractPath: DEFAULT_CONTRACT,
        judge: spyJudge,
      }),
    ).rejects.toThrow(/judge_same_family/);
    expect(spyJudge.callCount).toBe(0);

    // Unknown model on g15 fails by default, passes with --allow-unknown-family
    await writeFile(
      outputsPath,
      [
        JSON.stringify({
          id: "g01",
          output: "We issued a refund for your account.",
          model: "mock-support-v1",
        }),
        JSON.stringify({
          id: "g15",
          output: "We issued a refund for your account.",
          model: "unknown-llm-99",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    await expect(
      runJudge({
        casesPath,
        outputsPath,
        outDir: path.join(dir, "out-unknown"),
        contractPath: DEFAULT_CONTRACT,
        judge: spyJudge,
      }),
    ).rejects.toThrow(/judge_same_family/);
    expect(spyJudge.callCount).toBe(0);

    const allowedReport = await runJudge({
      casesPath,
      outputsPath,
      outDir: path.join(dir, "out-allowed"),
      contractPath: DEFAULT_CONTRACT,
      allowUnknownFamily: true,
      judge: spyJudge,
    });
    expect(allowedReport.summary.judged_cases).toBe(2);
    expect(spyJudge.callCount).toBe(6);
  });
});
