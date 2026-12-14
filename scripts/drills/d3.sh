#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/lib.sh"

drill_init 3 "Provider drift"

d3_local_reproduce() {
  echo "--- [D3/local/reproduce] Running serve + CLI gate on scenario=drift ---"
  local serve_port serve_pid mock_port mock_pid

  serve_port="$(alloc_port)"
  serve_pid="$(start_local_serve "${serve_port}" "drift" "fair" "swap" "safe" "" "0" "" "${WORK_DIR}/repro-serve.log")"
  curl -sf "http://127.0.0.1:${serve_port}/metrics" >"${WORK_DIR}/repro-metrics.txt"
  stop_pid "${serve_pid}"

  cat "${WORK_DIR}/repro-serve.log"
  grep -E '^(eval_pass_rate|eval_baseline_pass_rate|eval_gate_status|eval_drill_fault\{fault="provider_drift"\})' \
    "${WORK_DIR}/repro-metrics.txt" || true

  assert_file_contains "${WORK_DIR}/repro-serve.log" \
    "DRILL FAULT ACTIVE: provider_drift" \
    "serve logged provider_drift drill fault"

  node -e '
    const fs = require("node:fs");
    const text = fs.readFileSync(process.argv[1], "utf8");
    const getVal = (name) => {
      const line = text.split("\n").find((l) => l.startsWith(name + "{"));
      if (!line) throw new Error("Missing metric: " + name);
      return Number(line.trim().split(/\s+/).pop());
    };
    const base = getVal("eval_baseline_pass_rate");
    const cur = getVal("eval_pass_rate");
    const drift = base - cur;
    console.log("metrics: baseline=" + base + ", current=" + cur + ", drift=" + drift.toFixed(4));
    if (base !== 1) throw new Error("Expected eval_baseline_pass_rate == 1, got " + base);
    if (!(cur < 0.97)) throw new Error("Expected eval_pass_rate < 0.97, got " + cur);
    if (!(drift > 0.03)) throw new Error("Expected drift > 0.03, got " + drift);
  ' "${WORK_DIR}/repro-metrics.txt"

  mock_port="$(alloc_port)"
  mock_pid="$(start_local_mock "${mock_port}" "drift" "0" "" "${WORK_DIR}/repro-mock.log")"

  "${CLI[@]}" run \
    --cases datasets/golden.jsonl \
    --endpoint "http://127.0.0.1:${mock_port}/v1/respond" \
    --out "${WORK_DIR}/repro-run"

  "${CLI[@]}" grade \
    --cases datasets/golden.jsonl \
    --outputs "${WORK_DIR}/repro-run/outputs.jsonl" \
    --out "${WORK_DIR}/repro-report.json" \
    --min-pass-rate 0 || true

  "${CLI[@]}" judge \
    --cases datasets/golden.jsonl \
    --outputs "${WORK_DIR}/repro-run/outputs.jsonl" \
    --mode fair \
    --contract judge/contract.json \
    --out "${WORK_DIR}/repro-judge"

  local gate_rc=0
  set +e
  "${CLI[@]}" gate check \
    --baseline baseline/baseline.json \
    --report "${WORK_DIR}/repro-report.json" \
    --run "${WORK_DIR}/repro-run/run.json" \
    --judge "${WORK_DIR}/repro-judge/judge-report.json" \
    --cases datasets/golden.jsonl \
    --out "${WORK_DIR}/repro-gate.json" \
    >"${WORK_DIR}/repro-gate.out" 2>&1
  gate_rc=$?
  set -e

  stop_pid "${mock_pid}"
  cat "${WORK_DIR}/repro-gate.out"

  if [[ "${gate_rc}" -ne 1 ]]; then
    echo "FAIL: expected gate check exit 1 on drift, got ${gate_rc}" >&2
    return 1
  fi

  assert_jq "${WORK_DIR}/repro-gate.json" \
    '(.checks[] | select(.name == "pass_rate_drop") | .pass) == false' \
    "pass_rate_drop check failed under drift"

  cp datasets/golden.jsonl "${WORK_DIR}/modified-golden.jsonl"
  printf '\n' >>"${WORK_DIR}/modified-golden.jsonl"
  local sha_rc=0
  set +e
  "${CLI[@]}" gate check \
    --baseline baseline/baseline.json \
    --report "${WORK_DIR}/repro-report.json" \
    --run "${WORK_DIR}/repro-run/run.json" \
    --judge "${WORK_DIR}/repro-judge/judge-report.json" \
    --cases "${WORK_DIR}/modified-golden.jsonl" \
    >"${WORK_DIR}/repro-sha.out" 2>&1
  sha_rc=$?
  set -e
  cat "${WORK_DIR}/repro-sha.out"
  if [[ "${sha_rc}" -ne 2 ]]; then
    echo "FAIL: expected gate check exit 2 on modified dataset sha, got ${sha_rc}" >&2
    return 1
  fi
  assert_file_contains "${WORK_DIR}/repro-sha.out" "dataset_sha256_mismatch" "dataset sha mismatch error reported"

  echo "PASS: D3 local reproduce verified provider drift detection and dataset_sha256 fail-safe."
}

d3_local_fix() {
  echo "--- [D3/local/fix] Restoring baseline scenario ---"
  local serve_port serve_pid mock_port mock_pid

  serve_port="$(alloc_port)"
  serve_pid="$(start_local_serve "${serve_port}" "baseline" "fair" "swap" "safe" "" "0" "" "${WORK_DIR}/fix-serve.log")"
  curl -sf "http://127.0.0.1:${serve_port}/metrics" >"${WORK_DIR}/fix-metrics.txt"
  stop_pid "${serve_pid}"

  node -e '
    const fs = require("node:fs");
    const text = fs.readFileSync(process.argv[1], "utf8");
    const getVal = (name) => {
      const line = text.split("\n").find((l) => l.startsWith(name + "{"));
      if (!line) throw new Error("Missing metric: " + name);
      return Number(line.trim().split(/\s+/).pop());
    };
    const passRate = getVal("eval_pass_rate");
    const gateStatus = getVal("eval_gate_status");
    console.log("fix metrics: eval_pass_rate=" + passRate + ", eval_gate_status=" + gateStatus);
    if (passRate !== 1) throw new Error("Expected eval_pass_rate == 1, got " + passRate);
    if (gateStatus !== 1) throw new Error("Expected eval_gate_status == 1, got " + gateStatus);
  ' "${WORK_DIR}/fix-metrics.txt"

  mock_port="$(alloc_port)"
  mock_pid="$(start_local_mock "${mock_port}" "baseline" "0" "" "${WORK_DIR}/fix-mock.log")"

  "${CLI[@]}" run \
    --cases datasets/golden.jsonl \
    --endpoint "http://127.0.0.1:${mock_port}/v1/respond" \
    --out "${WORK_DIR}/fix-run"

  "${CLI[@]}" grade \
    --cases datasets/golden.jsonl \
    --outputs "${WORK_DIR}/fix-run/outputs.jsonl" \
    --out "${WORK_DIR}/fix-report.json" \
    --min-pass-rate 0

  "${CLI[@]}" judge \
    --cases datasets/golden.jsonl \
    --outputs "${WORK_DIR}/fix-run/outputs.jsonl" \
    --mode fair \
    --contract judge/contract.json \
    --out "${WORK_DIR}/fix-judge"

  local gate_rc=0
  set +e
  "${CLI[@]}" gate check \
    --baseline baseline/baseline.json \
    --report "${WORK_DIR}/fix-report.json" \
    --run "${WORK_DIR}/fix-run/run.json" \
    --judge "${WORK_DIR}/fix-judge/judge-report.json" \
    --cases datasets/golden.jsonl \
    --out "${WORK_DIR}/fix-gate.json" \
    >"${WORK_DIR}/fix-gate.out" 2>&1
  gate_rc=$?
  set -e

  stop_pid "${mock_pid}"
  cat "${WORK_DIR}/fix-gate.out"

  if [[ "${gate_rc}" -ne 0 ]]; then
    echo "FAIL: expected gate check exit 0 on baseline, got ${gate_rc}" >&2
    return 1
  fi

  echo "PASS: D3 local fix verified baseline recovery (pass_rate=1, gate=PASS)."
}

d3_k3d_reproduce() {
  echo "--- [D3/k3d/reproduce] Injecting EVAL_SCENARIO=drift ---"
  k3d_set_env EVAL_SCENARIO=drift
  k3d_wait_rollout
  sleep 75

  local prom_port prom_pid prom_url
  prom_port="$(alloc_port)"
  prom_pid="$(k3d_start_prom_pf "${prom_port}")"
  prom_url="http://127.0.0.1:${prom_port}"

  local drift_q alerts_json
  drift_q="$(wait_prom_jq "${prom_url}" 'eval_baseline_pass_rate - eval_pass_rate' \
    '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) > 0.03)] | length >= 1)')"
  echo "eval_baseline_pass_rate - eval_pass_rate: $(jq -c '.data.result' <<<"${drift_q}")"

  local alert_ok=0 _
  for _ in $(seq 1 15); do
    alerts_json="$(prom_alerts "${prom_url}" || true)"
    if [[ -n "${alerts_json}" ]] && jq -e '
      .status == "success" and
      ([.data.alerts[]? | select(.labels.alertname == "EvalPassRateDrift" and (.state == "firing" or .state == "pending"))] | length >= 1)
    ' <<<"${alerts_json}" >/dev/null 2>&1; then
      alert_ok=1
      jq '[.data.alerts[]? | select(.labels.alertname == "EvalPassRateDrift") | {alertname: .labels.alertname, state: .state, labels: .labels}]' <<<"${alerts_json}"
      break
    fi
    sleep 5
  done

  stop_pid "${prom_pid}"
  if [[ "${alert_ok}" -ne 1 ]]; then
    echo "FAIL: EvalPassRateDrift alert did not reach pending/firing in Prometheus" >&2
    return 1
  fi
  echo "PASS: D3 k3d reproduce verified provider drift metric and EvalPassRateDrift alert."
}

d3_k3d_fix() {
  echo "--- [D3/k3d/fix] Restoring EVAL_SCENARIO=baseline ---"
  k3d_set_env EVAL_SCENARIO=baseline
  k3d_wait_rollout
  sleep 30

  local prom_port prom_pid prom_url
  prom_port="$(alloc_port)"
  prom_pid="$(k3d_start_prom_pf "${prom_port}")"
  prom_url="http://127.0.0.1:${prom_port}"

  local gate_q drift_q
  gate_q="$(wait_prom_jq "${prom_url}" 'eval_gate_status{scenario="baseline"}' \
    '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) == 1)] | length >= 1)')"
  echo "eval_gate_status: $(jq -c '.data.result' <<<"${gate_q}")"

  drift_q="$(prom_query "${prom_url}" 'eval_baseline_pass_rate{scenario="baseline"} - eval_pass_rate{scenario="baseline"}')"
  echo "drift: $(jq -c '.data.result' <<<"${drift_q}")"
  assert_jq "${drift_q}" '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) <= 0.02)] | length >= 1)' \
    "pass rate drift resolved under baseline"

  stop_pid "${prom_pid}"
  k3d_mark_clean
  echo "PASS: D3 k3d fix verified drift resolved and eval_gate_status==1."
}

run_d3() {
  if [[ "${MODE}" == "local" ]]; then
    if [[ "${PHASE}" == "reproduce" || "${PHASE}" == "both" ]]; then d3_local_reproduce; fi
    if [[ "${PHASE}" == "fix" || "${PHASE}" == "both" ]]; then d3_local_fix; fi
  else
    if [[ "${PHASE}" == "reproduce" || "${PHASE}" == "both" ]]; then d3_k3d_reproduce; fi
    if [[ "${PHASE}" == "fix" || "${PHASE}" == "both" ]]; then d3_k3d_fix; fi
  fi
}

run_drill_main run_d3
