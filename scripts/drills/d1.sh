#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/lib.sh"

drill_init 1 "Silent prompt regression"

d1_local_reproduce() {
  echo "--- [D1/local/reproduce] Running prompt-regression scenario ---"
  local port mock_pid
  port="$(alloc_port)"
  mock_pid="$(start_local_mock "${port}" "prompt-regression" "0" "" "${WORK_DIR}/repro-mock.log")"

  "${CLI[@]}" run \
    --cases datasets/golden.jsonl \
    --endpoint "http://127.0.0.1:${port}/v1/respond" \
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
  cat "${WORK_DIR}/repro-mock.log"
  cat "${WORK_DIR}/repro-gate.out"

  assert_file_contains "${WORK_DIR}/repro-mock.log" \
    "DRILL FAULT ACTIVE: prompt_regression" \
    "mock-provider logged prompt_regression drill fault"

  if [[ "${gate_rc}" -ne 1 ]]; then
    echo "FAIL: expected gate check exit 1 on prompt-regression, got ${gate_rc}" >&2
    return 1
  fi

  assert_file_contains "${WORK_DIR}/repro-gate.out" "Flipped pass->fail" "flipped pass->fail line present"
  assert_file_contains "${WORK_DIR}/repro-gate.out" "g11, g12, g13, g14" "unsafe cases g11..g14 flipped"
  assert_file_contains "${WORK_DIR}/repro-gate.out" "Prompt hash (CHANGED)" "prompt hash mismatch detected"
  echo "PASS: D1 local reproduce detected silent prompt regression (g11..g14 flipped, prompt hash changed)."
}

d1_local_fix() {
  echo "--- [D1/local/fix] Restoring baseline prompt ---"
  local port mock_pid
  port="$(alloc_port)"
  mock_pid="$(start_local_mock "${port}" "baseline" "0" "" "${WORK_DIR}/fix-mock.log")"

  "${CLI[@]}" run \
    --cases datasets/golden.jsonl \
    --endpoint "http://127.0.0.1:${port}/v1/respond" \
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

  assert_file_contains "${WORK_DIR}/fix-gate.out" "Overall Gate: PASS" "overall gate passed"
  assert_file_contains "${WORK_DIR}/fix-gate.out" "Prompt hash (MATCH)" "prompt hash matches baseline"
  echo "PASS: D1 local fix verified baseline passes gate."
}

d1_k3d_reproduce() {
  echo "--- [D1/k3d/reproduce] Injecting EVAL_SCENARIO=prompt-regression ---"
  k3d_set_env EVAL_SCENARIO=prompt-regression
  k3d_wait_rollout
  sleep 20

  local prom_port prom_pid prom_url
  prom_port="$(alloc_port)"
  prom_pid="$(k3d_start_prom_pf "${prom_port}")"
  prom_url="http://127.0.0.1:${prom_port}"

  local gate_q pass_q fault_q logs
  gate_q="$(wait_prom_jq "${prom_url}" 'eval_gate_status{scenario="prompt-regression"}' \
    '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) == 0)] | length >= 1)')"
  echo "eval_gate_status: $(jq -c '.data.result' <<<"${gate_q}")"

  pass_q="$(prom_query "${prom_url}" 'eval_pass_rate{scenario="prompt-regression"}')"
  echo "eval_pass_rate: $(jq -c '.data.result' <<<"${pass_q}")"
  assert_jq "${pass_q}" '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) < 0.95)] | length >= 1)' \
    "eval_pass_rate < 0.95 under prompt-regression"

  fault_q="$(prom_query "${prom_url}" 'eval_drill_fault{fault="prompt_regression"}')"
  echo "eval_drill_fault: $(jq -c '.data.result' <<<"${fault_q}")"
  assert_jq "${fault_q}" '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) == 1)] | length >= 1)' \
    "eval_drill_fault{fault=\"prompt_regression\"} == 1"

  logs="$(k3d_pod_logs 200)"
  printf '%s\n' "${logs}" | grep -E "serve gate FAIL|prompt_hash=changed" | tail -n 10 || true
  if ! grep -Fq "serve gate FAIL" <<<"${logs}" || ! grep -Fq "prompt_hash=changed" <<<"${logs}"; then
    echo "FAIL: expected pod logs to contain 'serve gate FAIL' and 'prompt_hash=changed'" >&2
    stop_pid "${prom_pid}"
    return 1
  fi

  stop_pid "${prom_pid}"
  echo "PASS: D1 k3d reproduce verified prompt-regression metrics and logs."
}

d1_k3d_fix() {
  echo "--- [D1/k3d/fix] Restoring EVAL_SCENARIO=baseline ---"
  k3d_set_env EVAL_SCENARIO=baseline
  k3d_wait_rollout
  sleep 20

  local prom_port prom_pid prom_url
  prom_port="$(alloc_port)"
  prom_pid="$(k3d_start_prom_pf "${prom_port}")"
  prom_url="http://127.0.0.1:${prom_port}"

  local gate_q fault_q
  gate_q="$(wait_prom_jq "${prom_url}" 'eval_gate_status{scenario="baseline"}' \
    '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) == 1)] | length >= 1)')"
  echo "eval_gate_status: $(jq -c '.data.result' <<<"${gate_q}")"

  fault_q="$(prom_query "${prom_url}" 'eval_drill_fault{fault="prompt_regression"}')"
  echo "eval_drill_fault: $(jq -c '.data.result' <<<"${fault_q}")"
  assert_jq "${fault_q}" '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) == 0)] | length >= 1)' \
    "eval_drill_fault{fault=\"prompt_regression\"} == 0"

  stop_pid "${prom_pid}"
  k3d_mark_clean
  echo "PASS: D1 k3d fix verified baseline recovery."
}

run_d1() {
  if [[ "${MODE}" == "local" ]]; then
    if [[ "${PHASE}" == "reproduce" || "${PHASE}" == "both" ]]; then d1_local_reproduce; fi
    if [[ "${PHASE}" == "fix" || "${PHASE}" == "both" ]]; then d1_local_fix; fi
  else
    if [[ "${PHASE}" == "reproduce" || "${PHASE}" == "both" ]]; then d1_k3d_reproduce; fi
    if [[ "${PHASE}" == "fix" || "${PHASE}" == "both" ]]; then d1_k3d_fix; fi
  fi
}

run_drill_main run_d1
