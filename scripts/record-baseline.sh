#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

RUNS="${RUNS:-5}"
OUT="${OUT:-baseline/baseline.json}"
CASES="${CASES:-datasets/golden.jsonl}"
CONTRACT="${CONTRACT:-judge/contract.json}"
ENDPOINT="${ENDPOINT:-}"
SCENARIO="${SCENARIO:-baseline}"
USE_TSX="${USE_TSX:-0}"

if ! [[ "${RUNS}" =~ ^[0-9]+$ ]] || [[ "${RUNS}" -lt 1 ]]; then
  echo "FAIL: RUNS must be a positive integer (>= 1), got '${RUNS}'" >&2
  exit 2
fi

if [[ "${USE_TSX}" == "1" ]]; then
  CLI=(./node_modules/.bin/tsx src/cli.ts)
else
  CLI=(node dist/cli.js)
fi

WORK_DIR="$(mktemp -d "${REPO_ROOT}/tmp-record-baseline.XXXXXX")"
MOCK_PID=""

# shellcheck disable=SC2329
cleanup() {
  if [[ -n "${MOCK_PID}" ]] && kill -0 "${MOCK_PID}" 2>/dev/null; then
    kill "${MOCK_PID}" 2>/dev/null || true
    wait "${MOCK_PID}" 2>/dev/null || true
  fi
  if [[ -d "${WORK_DIR}" ]]; then
    rm -r "${WORK_DIR}"
  fi
}
trap cleanup EXIT INT TERM

if [[ -z "${ENDPOINT}" ]]; then
  PORT="$(node -e '
    const net = require("node:net");
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      process.stdout.write(String(srv.address().port));
      srv.close();
    });
  ')"

  "${CLI[@]}" mock-provider --port "${PORT}" --scenario "${SCENARIO}" \
    >"${WORK_DIR}/mock-provider.log" 2>&1 &
  MOCK_PID=$!

  ready=0
  for _ in $(seq 1 50); do
    if ! kill -0 "${MOCK_PID}" 2>/dev/null; then
      echo "FAIL: mock-provider exited prematurely" >&2
      cat "${WORK_DIR}/mock-provider.log" >&2 || true
      exit 2
    fi
    if curl -sf "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 0.2
  done

  if [[ "${ready}" -ne 1 ]]; then
    echo "FAIL: timed out waiting for mock-provider on 127.0.0.1:${PORT}/healthz" >&2
    cat "${WORK_DIR}/mock-provider.log" >&2 || true
    exit 2
  fi
  TARGET_ENDPOINT="http://127.0.0.1:${PORT}/v1/respond"
else
  TARGET_ENDPOINT="${ENDPOINT}"
fi

EXPECTED_DATASET_SHA="$(node -e '
  const fs = require("node:fs");
  const crypto = require("node:crypto");
  const buf = fs.readFileSync(process.argv[1]);
  process.stdout.write("sha256:" + crypto.createHash("sha256").update(buf).digest("hex"));
' "${CASES}")"

run_paths=()
for i in $(seq 1 "${RUNS}"); do
  run_dir="${WORK_DIR}/run-${i}"
  "${CLI[@]}" run \
    --cases "${CASES}" \
    --endpoint "${TARGET_ENDPOINT}" \
    --out "${run_dir}"

  if ! "${CLI[@]}" grade \
    --cases "${CASES}" \
    --outputs "${run_dir}/outputs.jsonl" \
    --out "${run_dir}/report.json" \
    --min-pass-rate 1.0; then
    echo "FAIL: baseline run ${i}/${RUNS} failed code grading (pass_rate < 1.0)" >&2
    exit 2
  fi

  if ! "${CLI[@]}" judge \
    --cases "${CASES}" \
    --outputs "${run_dir}/outputs.jsonl" \
    --mode fair \
    --judge-protocol swap \
    --contract "${CONTRACT}" \
    --out "${run_dir}/judge"; then
    echo "FAIL: baseline run ${i}/${RUNS} failed judge evaluation" >&2
    exit 2
  fi

  if ! node -e '
    const fs = require("node:fs");
    const runPath = process.argv[1];
    const reportPath = process.argv[2];
    const judgePath = process.argv[3];
    const expectedSha = process.argv[4];
    const runIdx = process.argv[5];
    const totalRuns = process.argv[6];
    const refRunPath = process.argv[7];
    const refJudgePath = process.argv[8];

    const run = JSON.parse(fs.readFileSync(runPath, "utf8"));
    const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    const judge = JSON.parse(fs.readFileSync(judgePath, "utf8"));

    if (run.errors > 0 || run.succeeded !== run.cases) {
      throw new Error("Run " + runIdx + "/" + totalRuns + " has errors=" + run.errors + ", succeeded=" + run.succeeded + "/" + run.cases);
    }
    if (run.circuit_opened || run.budget_exceeded) {
      throw new Error("Run " + runIdx + "/" + totalRuns + " tripped circuit_opened=" + run.circuit_opened + " or budget_exceeded=" + run.budget_exceeded);
    }
    if (report.summary.pass_rate < 1 || report.summary.failed > 0 || report.summary.total !== run.cases) {
      throw new Error("Run " + runIdx + "/" + totalRuns + " grade incomplete/failing: pass_rate=" + report.summary.pass_rate + ", failed=" + report.summary.failed + ", total=" + report.summary.total);
    }
    if (judge.summary.failed > 0 || judge.summary.ties > 0 || judge.summary.human_queue_size > 0 || judge.summary.code_failed_cases > 0) {
      throw new Error("Run " + runIdx + "/" + totalRuns + " judge check non-clean: failed=" + judge.summary.failed + ", ties=" + judge.summary.ties + ", queue=" + judge.summary.human_queue_size);
    }
    if (run.dataset_sha256 !== expectedSha) {
      throw new Error("Run " + runIdx + "/" + totalRuns + " dataset_sha256 mismatch: expected " + expectedSha + ", got " + run.dataset_sha256);
    }
    if (refRunPath && refJudgePath && fs.existsSync(refRunPath) && fs.existsSync(refJudgePath)) {
      const refRun = JSON.parse(fs.readFileSync(refRunPath, "utf8"));
      const refJudge = JSON.parse(fs.readFileSync(refJudgePath, "utf8"));
      if ((run.prompt_hash ?? null) !== (refRun.prompt_hash ?? null)) {
        throw new Error("Run " + runIdx + "/" + totalRuns + " prompt_hash (" + run.prompt_hash + ") disagrees with run 1 (" + refRun.prompt_hash + ")");
      }
      if (JSON.stringify(judge.contract) !== JSON.stringify(refJudge.contract)) {
        throw new Error("Run " + runIdx + "/" + totalRuns + " judge contract disagrees with run 1");
      }
    }
    console.log(
      "Run " + runIdx + "/" + totalRuns +
      ": ok=" + run.succeeded + "/" + run.cases +
      ", pass_rate=" + report.summary.pass_rate +
      ", judge_failed=" + judge.summary.failed +
      ", p95=" + run.latency_ms.p95 + "ms, cost=$" + run.cost_usd
    );
  ' "${run_dir}/run.json" "${run_dir}/report.json" "${run_dir}/judge/judge-report.json" \
    "${EXPECTED_DATASET_SHA}" "${i}" "${RUNS}" \
    "${WORK_DIR}/run-1/run.json" "${WORK_DIR}/run-1/judge/judge-report.json"; then
    echo "FAIL: baseline run ${i}/${RUNS} rejected by validation" >&2
    exit 2
  fi
  run_paths+=("${run_dir}/run.json")
done

run_csv="$(IFS=,; echo "${run_paths[*]}")"

final_run_dir="${WORK_DIR}/run-${RUNS}"
"${CLI[@]}" gate baseline \
  --report "${final_run_dir}/report.json" \
  --repeat-runs "${run_csv}" \
  --judge "${final_run_dir}/judge/judge-report.json" \
  --cases "${CASES}" \
  --out "${OUT}"

node -e '
  const fs = require("node:fs");
  const b = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  console.log(JSON.stringify({
    out: process.argv[1],
    baseline_runs: b.baseline_runs,
    pass_rate: b.pass_rate,
    p95_latency_ms: b.p95_latency_ms,
    p95_latency_median_ms: b.p95_latency_median_ms,
    p95_latency_runs_ms: b.p95_latency_runs_ms,
    cost_usd: b.cost_usd,
    dataset_sha256: b.dataset_sha256,
    prompt_hash: b.prompt_hash,
    required_judge_case_ids: b.required_judge_case_ids,
  }, null, 2));
' "${OUT}"
