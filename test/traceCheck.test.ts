import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InputError } from "../src/dataset.js";
import {
  analyzeTraces,
  formatTraceCheckReport,
  type TraceCheckReport,
} from "../src/telemetry/traceCheck.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const TSX_BIN = path.join(ROOT, "node_modules", ".bin", "tsx");
const CLI_PATH = path.join(ROOT, "src", "cli.ts");

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "n8n-eval-tracecheck-"));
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

function makeOtlpResourceSpans(
  serviceName: string,
  spans: Array<{
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    name: string;
  }>,
) {
  return {
    resource: {
      attributes: [{ key: "service.name", value: { stringValue: serviceName } }],
    },
    scopeSpans: [
      {
        scope: { name: serviceName, version: "0.1.0" },
        spans,
      },
    ],
  };
}

function buildLinkedOtlpPayloads(traceId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa") {
  const evalPayload = {
    resourceSpans: [
      makeOtlpResourceSpans("n8n-ai-eval-gate", [
        { traceId, spanId: "1111111111111111", name: "eval.run" },
        {
          traceId,
          spanId: "2222222222222222",
          parentSpanId: "1111111111111111",
          name: "eval.case",
        },
        {
          traceId,
          spanId: "3333333333333333",
          parentSpanId: "2222222222222222",
          name: "gen_ai.chat",
        },
      ]),
    ],
  };
  const workflowPayload = {
    resourceSpans: [
      makeOtlpResourceSpans("n8n-mock-workflow", [
        {
          traceId,
          spanId: "4444444444444444",
          parentSpanId: "3333333333333333",
          name: "n8n.webhook",
        },
        {
          traceId,
          spanId: "5555555555555555",
          parentSpanId: "4444444444444444",
          name: "n8n.subworkflow.classify",
        },
      ]),
    ],
  };
  return { evalPayload, workflowPayload };
}

function buildOrphanOtlpPayloads() {
  const mainTraceId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const orphanTraceId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  return [
    {
      resourceSpans: [
        makeOtlpResourceSpans("n8n-ai-eval-gate", [
          { traceId: mainTraceId, spanId: "1111111111111111", name: "eval.run" },
          {
            traceId: mainTraceId,
            spanId: "2222222222222222",
            parentSpanId: "1111111111111111",
            name: "eval.case",
          },
          {
            traceId: mainTraceId,
            spanId: "3333333333333333",
            parentSpanId: "2222222222222222",
            name: "gen_ai.chat",
          },
        ]),
      ],
    },
    {
      resourceSpans: [
        makeOtlpResourceSpans("n8n-mock-workflow", [
          {
            traceId: mainTraceId,
            spanId: "4444444444444444",
            parentSpanId: "3333333333333333",
            name: "n8n.webhook",
          },
          {
            traceId: orphanTraceId,
            spanId: "5555555555555555",
            name: "n8n.subworkflow.classify",
          },
        ]),
      ],
    },
  ];
}

function buildLinkedJaegerData(traceId = "10101010101010101010101010101010") {
  return {
    data: [
      {
        traceID: traceId,
        processes: {
          p1: { serviceName: "n8n-ai-eval-gate" },
          p2: { serviceName: "n8n-mock-workflow" },
        },
        spans: [
          {
            traceID: traceId,
            spanID: "1111111111111111",
            operationName: "eval.run",
            processID: "p1",
            references: [],
          },
          {
            traceID: traceId,
            spanID: "2222222222222222",
            operationName: "eval.case",
            processID: "p1",
            references: [
              { refType: "CHILD_OF", traceID: traceId, spanID: "1111111111111111" },
            ],
          },
          {
            traceID: traceId,
            spanID: "3333333333333333",
            operationName: "gen_ai.chat",
            processID: "p1",
            references: [
              { refType: "CHILD_OF", traceID: traceId, spanID: "2222222222222222" },
            ],
          },
          {
            traceID: traceId,
            spanID: "4444444444444444",
            operationName: "n8n.webhook",
            processID: "p2",
            references: [
              { refType: "CHILD_OF", traceID: traceId, spanID: "3333333333333333" },
            ],
          },
          {
            traceID: traceId,
            spanID: "5555555555555555",
            operationName: "n8n.subworkflow.classify",
            processID: "p2",
            references: [
              { refType: "CHILD_OF", traceID: traceId, spanID: "4444444444444444" },
            ],
          },
        ],
      },
    ],
  };
}

describe("traceCheck: analyzeTraces, formatTraceCheckReport, and CLI trace-check", () => {
  it("analyzes linked OTLP JSON (single payload & array of payloads) and formats report", () => {
    const { evalPayload, workflowPayload } = buildLinkedOtlpPayloads();
    const singlePayload = {
      resourceSpans: [
        ...evalPayload.resourceSpans,
        ...workflowPayload.resourceSpans,
      ],
    };

    const singleReport = analyzeTraces(singlePayload);
    expect(singleReport.format).toBe("otlp");
    expect(singleReport.total_spans).toBe(5);
    expect(singleReport.trace_count).toBe(1);
    expect(singleReport.subworkflow_total).toBe(1);
    expect(singleReport.subworkflow_linked).toBe(1);
    expect(singleReport.subworkflow_orphan).toBe(0);
    expect(singleReport.all_subworkflow_linked).toBe(true);
    expect(singleReport.orphan_traces).toEqual([]);
    expect(singleReport.traces[0].services).toEqual([
      "n8n-ai-eval-gate",
      "n8n-mock-workflow",
    ]);
    expect(singleReport.traces[0].roots).toEqual([
      {
        span_id: "1111111111111111",
        name: "eval.run",
        service: "n8n-ai-eval-gate",
      },
    ]);

    const arrayReport = analyzeTraces([evalPayload, workflowPayload, workflowPayload]);
    expect(arrayReport.format).toBe("otlp");
    expect(arrayReport.total_spans).toBe(5);
    expect(arrayReport.trace_count).toBe(1);
    expect(arrayReport.all_subworkflow_linked).toBe(true);
    expect(arrayReport.subworkflow_orphan).toBe(0);
    expect(arrayReport.orphan_traces).toEqual([]);

    const formatted = formatTraceCheckReport(arrayReport);
    expect(formatted).toContain("Trace Check (otlp): traces=1, total_spans=5, orphan_traces=0");
    expect(formatted).toContain(
      "Sub-workflow spans (n8n.subworkflow.classify): total=1, linked=1, orphan=0, all_linked=true",
    );
    expect(formatted).toContain("roots=[n8n-ai-eval-gate:eval.run]");
    expect(formatted).toContain("sub_linked=1/1 orphan=false");
  });

  it("detects orphan n8n.subworkflow.classify in a separate OTLP trace", () => {
    const payloads = buildOrphanOtlpPayloads();
    const report = analyzeTraces(payloads);

    expect(report.format).toBe("otlp");
    expect(report.trace_count).toBe(2);
    expect(report.subworkflow_total).toBe(1);
    expect(report.subworkflow_linked).toBe(0);
    expect(report.subworkflow_orphan).toBe(1);
    expect(report.all_subworkflow_linked).toBe(false);
    expect(report.orphan_traces).toEqual(["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]);

    const orphanSummary = report.traces.find(
      (t) => t.trace_id === "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    );
    expect(orphanSummary?.is_orphan_trace).toBe(true);
    expect(orphanSummary?.orphan_subworkflow_spans).toBe(1);

    const formatted = formatTraceCheckReport(report);
    expect(formatted).toContain("orphan_traces=1");
    expect(formatted).toContain("all_linked=false");
    expect(formatted).toContain("orphan=true");
  });

  it("analyzes Jaeger /api/traces JSON (single & merged array with deduplication) for linked and orphan topologies", () => {
    const linkedSingle = buildLinkedJaegerData();
    const singleReport = analyzeTraces(linkedSingle);
    expect(singleReport.format).toBe("jaeger");
    expect(singleReport.total_spans).toBe(5);
    expect(singleReport.trace_count).toBe(1);
    expect(singleReport.all_subworkflow_linked).toBe(true);
    expect(singleReport.subworkflow_orphan).toBe(0);
    expect(singleReport.orphan_traces).toEqual([]);

    // Merged array [gateTraces, mockWorkflowTraces] with overlapping/duplicate spans
    const traceId = "20202020202020202020202020202020";
    const gateTraces = {
      data: [
        {
          traceID: traceId,
          processes: { p1: { serviceName: "n8n-ai-eval-gate" } },
          spans: [
            {
              traceID: traceId,
              spanID: "1111111111111111",
              operationName: "eval.run",
              processID: "p1",
              references: [],
            },
            {
              traceID: traceId,
              spanID: "2222222222222222",
              operationName: "eval.case",
              processID: "p1",
              references: [
                { refType: "CHILD_OF", traceID: traceId, spanID: "1111111111111111" },
              ],
            },
            {
              traceID: traceId,
              spanID: "3333333333333333",
              operationName: "gen_ai.chat",
              processID: "p1",
              references: [
                { refType: "CHILD_OF", traceID: traceId, spanID: "2222222222222222" },
              ],
            },
          ],
        },
      ],
    };
    const mockWorkflowTraces = {
      data: [
        {
          traceID: traceId,
          processes: {
            p1: { serviceName: "n8n-ai-eval-gate" },
            p2: { serviceName: "n8n-mock-workflow" },
          },
          spans: [
            // Duplicate gen_ai.chat span that must be deduplicated
            {
              traceID: traceId,
              spanID: "3333333333333333",
              operationName: "gen_ai.chat",
              processID: "p1",
              references: [
                { refType: "CHILD_OF", traceID: traceId, spanID: "2222222222222222" },
              ],
            },
            {
              traceID: traceId,
              spanID: "4444444444444444",
              operationName: "n8n.webhook",
              processID: "p2",
              references: [
                { refType: "CHILD_OF", traceID: traceId, spanID: "3333333333333333" },
              ],
            },
            {
              traceID: traceId,
              spanID: "5555555555555555",
              operationName: "n8n.subworkflow.classify",
              processID: "p2",
              references: [
                { refType: "CHILD_OF", traceID: traceId, spanID: "4444444444444444" },
              ],
            },
          ],
        },
      ],
    };

    const mergedLinkedReport = analyzeTraces([gateTraces, mockWorkflowTraces]);
    expect(mergedLinkedReport.format).toBe("jaeger");
    expect(mergedLinkedReport.total_spans).toBe(5);
    expect(mergedLinkedReport.trace_count).toBe(1);
    expect(mergedLinkedReport.all_subworkflow_linked).toBe(true);
    expect(mergedLinkedReport.subworkflow_orphan).toBe(0);
    expect(mergedLinkedReport.orphan_traces).toEqual([]);

    // Orphan Jaeger topology: n8n.subworkflow.classify in separate trace with no parent reference
    const orphanTraceId = "30303030303030303030303030303030";
    const orphanMockWorkflowTraces = {
      data: [
        {
          traceID: traceId,
          processes: { p2: { serviceName: "n8n-mock-workflow" } },
          spans: [
            {
              traceID: traceId,
              spanID: "4444444444444444",
              operationName: "n8n.webhook",
              processID: "p2",
              references: [
                { refType: "CHILD_OF", traceID: traceId, spanID: "3333333333333333" },
              ],
            },
          ],
        },
        {
          traceID: orphanTraceId,
          processes: { p2: { serviceName: "n8n-mock-workflow" } },
          spans: [
            {
              traceID: orphanTraceId,
              spanID: "5555555555555555",
              operationName: "n8n.subworkflow.classify",
              processID: "p2",
              references: [],
            },
          ],
        },
      ],
    };

    const orphanReport = analyzeTraces([gateTraces, orphanMockWorkflowTraces]);
    expect(orphanReport.format).toBe("jaeger");
    expect(orphanReport.trace_count).toBe(2);
    expect(orphanReport.subworkflow_total).toBe(1);
    expect(orphanReport.subworkflow_linked).toBe(0);
    expect(orphanReport.subworkflow_orphan).toBe(1);
    expect(orphanReport.all_subworkflow_linked).toBe(false);
    expect(orphanReport.orphan_traces).toEqual([orphanTraceId]);
  });

  it("throws InputError on invalid JSON structure", () => {
    expect(() => analyzeTraces({})).toThrow(InputError);
    expect(() => analyzeTraces(null)).toThrow(InputError);
    expect(() => analyzeTraces("not traces")).toThrow(InputError);
    expect(() => analyzeTraces([])).toThrow(InputError);
    expect(() => analyzeTraces([{ spans: [] }])).toThrow(InputError);
  });

  it("CLI eval-runner trace-check enforces --expect-linked and --expect-orphan exit codes", async () => {
    const dir = await makeTempDir();
    const linkedPath = path.join(dir, "linked.json");
    const orphanPath = path.join(dir, "orphan.json");

    const { evalPayload, workflowPayload } = buildLinkedOtlpPayloads();
    await writeFile(linkedPath, JSON.stringify([evalPayload, workflowPayload]), "utf8");
    await writeFile(orphanPath, JSON.stringify(buildOrphanOtlpPayloads()), "utf8");

    const linkedOk = await runCli([
      "trace-check",
      "--input",
      linkedPath,
      "--expect-linked",
      "--json",
    ]);
    expect(linkedOk.code).toBe(0);
    const parsedLinked = JSON.parse(linkedOk.stdout) as TraceCheckReport;
    expect(parsedLinked.all_subworkflow_linked).toBe(true);
    expect(parsedLinked.subworkflow_orphan).toBe(0);

    const linkedFailOnOrphanFile = await runCli([
      "trace-check",
      "--input",
      orphanPath,
      "--expect-linked",
    ]);
    expect(linkedFailOnOrphanFile.code).toBe(1);
    expect(linkedFailOnOrphanFile.stdout).toContain("all_linked=false");

    const orphanOk = await runCli([
      "trace-check",
      "--input",
      orphanPath,
      "--expect-orphan",
    ]);
    expect(orphanOk.code).toBe(0);
    expect(orphanOk.stdout).toContain("orphan=1");

    const orphanFailOnLinkedFile = await runCli([
      "trace-check",
      "--input",
      linkedPath,
      "--expect-orphan",
    ]);
    expect(orphanFailOnLinkedFile.code).toBe(1);
  });
});
