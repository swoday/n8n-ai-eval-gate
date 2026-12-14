#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const USAGE = `Usage:
  trace-check.mjs --input <traces.json> [--expect-linked] [--expect-orphan] [--json] [--help]

Options:
  --input <path>    Path to OTLP JSON or Jaeger /api/traces JSON file (required)
  --expect-linked   Exit 1 unless all sub-workflow spans are linked
  --expect-orphan   Exit 1 unless at least one orphan sub-workflow span or orphan trace exists
  --json            Output TraceCheckReport as JSON
  --help, -h        Show this help message
`;

let analyzeTraces;
let formatTraceCheckReport;
try {
  ({ analyzeTraces, formatTraceCheckReport } = await import(
    "../../dist/telemetry/traceCheck.js"
  ));
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(
    `Error: failed to load ../../dist/telemetry/traceCheck.js (${msg}). Run "npm run build" first.\n`,
  );
  process.exit(2);
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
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
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Usage error: ${msg}\n${USAGE}`);
    return 2;
  }

  if (parsed.values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const inputPath = parsed.values.input;
  if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
    process.stderr.write(`Error: Missing required flag --input <path>\n${USAGE}`);
    return 2;
  }

  let raw;
  try {
    raw = await readFile(inputPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: Cannot read trace file "${inputPath}": ${msg}\n`);
    return 2;
  }

  let json;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: Malformed JSON in trace file "${inputPath}": ${msg}\n`);
    return 2;
  }

  let report;
  try {
    report = analyzeTraces(json);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${msg}\n`);
    return 2;
  }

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

const code = await main();
process.exitCode = code;
