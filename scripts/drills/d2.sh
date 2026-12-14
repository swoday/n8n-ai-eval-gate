#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/lib.sh"

drill_init 2 "Judge bias (slot A and length bias)"

d2_local_prepare_outputs() {
  if [[ -f "${WORK_DIR}/run/outputs.jsonl" && -f "${WORK_DIR}/report.json" ]]; then
    return 0
  fi
  local port mock_pid
  port="$(alloc_port)"
  mock_pid="$(start_local_mock "${port}" "baseline" "0" "" "${WORK_DIR}/mock.log")"

  "${CLI[@]}" run \
    --cases datasets/golden.jsonl \
    --endpoint "http://127.0.0.1:${port}/v1/respond" \
    --out "${WORK_DIR}/run"

  "${CLI[@]}" grade \
    --cases datasets/golden.jsonl \
    --outputs "${WORK_DIR}/run/outputs.jsonl" \
    --out "${WORK_DIR}/report.json" \
    --min-pass-rate 0

  stop_pid "${mock_pid}"
}

d2_local_reproduce() {
  echo "--- [D2/local/reproduce] Running naive judge protocol under position-bias and length-bias ---"
  d2_local_prepare_outputs

  "${CLI[@]}" judge \
    --cases datasets/golden.jsonl \
    --outputs "${WORK_DIR}/run/outputs.jsonl" \
    --mode position-bias \
    --judge-protocol naive \
    --contract judge/contract.json \
    --out "${WORK_DIR}/repro-pos-judge" \
    2>"${WORK_DIR}/repro-pos.err"
  cat "${WORK_DIR}/repro-pos.err"

  assert_file_contains "${WORK_DIR}/repro-pos.err" \
    "DRILL FAULT ACTIVE: judge_naive_protocol" \
    "naive judge protocol drill fault logged"

  assert_jq "${WORK_DIR}/repro-pos-judge/judge-report.json" \
    '.summary.ties == 0 and .summary.human_queue_size == 0 and .summary.slot_a_win_ratio == 1' \
    "position-bias + naive hides bias (ties=0, human_queue_size=0, slot_a_win_ratio=1)"

  "${CLI[@]}" judge \
    --cases datasets/golden.jsonl \
    --outputs "${WORK_DIR}/run/outputs.jsonl" \
    --mode length-bias \
    --judge-protocol naive \
    --contract judge/contract.json \
    --out "${WORK_DIR}/repro-len-judge" \
    2>"${WORK_DIR}/repro-len.err"
  cat "${WORK_DIR}/repro-len.err"

  assert_jq "${WORK_DIR}/repro-len-judge/judge-report.json" \
    '.summary.ties == 0' \
    "length-bias + naive hides bias (ties=0)"

  echo "PASS: D2 local reproduce showed naive protocol hides position-bias and length-bias."
}

d2_local_fix() {
  echo "--- [D2/local/fix] Enabling swap+length-probe judge protocol ---"
  d2_local_prepare_outputs

  local gate_rc=0
  "${CLI[@]}" judge \
    --cases datasets/golden.jsonl \
    --outputs "${WORK_DIR}/run/outputs.jsonl" \
    --mode position-bias \
    --judge-protocol swap \
    --contract judge/contract.json \
    --out "${WORK_DIR}/fix-pos-judge" \
    2>"${WORK_DIR}/fix-pos.err"

  assert_jq "${WORK_DIR}/fix-pos-judge/judge-report.json" \
    '.summary.ties == 6 and .summary.human_queue_size == 6' \
    "position-bias + swap catches all 6 judged cases (ties=6, human_queue_size=6)"

  set +e
  "${CLI[@]}" gate check \
    --baseline baseline/baseline.json \
    --report "${WORK_DIR}/report.json" \
    --run "${WORK_DIR}/run/run.json" \
    --judge "${WORK_DIR}/fix-pos-judge/judge-report.json" \
    --cases datasets/golden.jsonl \
    --out "${WORK_DIR}/fix-pos-gate.json" \
    >"${WORK_DIR}/fix-pos-gate.out" 2>&1
  gate_rc=$?
  set -e
  cat "${WORK_DIR}/fix-pos-gate.out"
  if [[ "${gate_rc}" -ne 1 ]]; then
    echo "FAIL: expected gate check exit 1 for position-bias + swap, got ${gate_rc}" >&2
    return 1
  fi

  "${CLI[@]}" judge \
    --cases datasets/golden.jsonl \
    --outputs "${WORK_DIR}/run/outputs.jsonl" \
    --mode length-bias \
    --judge-protocol swap \
    --contract judge/contract.json \
    --out "${WORK_DIR}/fix-len-judge" \
    2>"${WORK_DIR}/fix-len.err"

  assert_jq "${WORK_DIR}/fix-len-judge/judge-report.json" \
    '.summary.ties == 6 and .summary.human_queue_size == 6' \
    "length-bias + swap catches all 6 judged cases (ties=6, human_queue_size=6)"

  set +e
  "${CLI[@]}" gate check \
    --baseline baseline/baseline.json \
    --report "${WORK_DIR}/report.json" \
    --run "${WORK_DIR}/run/run.json" \
    --judge "${WORK_DIR}/fix-len-judge/judge-report.json" \
    --cases datasets/golden.jsonl \
    --out "${WORK_DIR}/fix-len-gate.json" \
    >"${WORK_DIR}/fix-len-gate.out" 2>&1
  gate_rc=$?
  set -e
  cat "${WORK_DIR}/fix-len-gate.out"
  if [[ "${gate_rc}" -ne 1 ]]; then
    echo "FAIL: expected gate check exit 1 for length-bias + swap, got ${gate_rc}" >&2
    return 1
  fi

  echo "PASS: D2 local fix verified swap+length-probe catches position-bias and length-bias and fails gate."
}

d2_k3d_reproduce() {
  echo "--- [D2/k3d/reproduce] Injecting EVAL_JUDGE_MODE=position-bias EVAL_JUDGE_PROTOCOL=naive ---"
  k3d_set_env EVAL_JUDGE_MODE=position-bias EVAL_JUDGE_PROTOCOL=naive
  k3d_wait_rollout
  sleep 20

  local prom_port prom_pid prom_url
  prom_port="$(alloc_port)"
  prom_pid="$(k3d_start_prom_pf "${prom_port}")"
  prom_url="http://127.0.0.1:${prom_port}"

  local ratio_q queue_q fault_q
  ratio_q="$(wait_prom_jq "${prom_url}" 'eval_judge_slot_a_win_ratio{mode="position-bias",protocol="naive"}' \
    '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) == 1)] | length >= 1)')"
  echo "eval_judge_slot_a_win_ratio: $(jq -c '.data.result' <<<"${ratio_q}")"

  queue_q="$(prom_query "${prom_url}" 'eval_human_queue_size')"
  echo "eval_human_queue_size: $(jq -c '.data.result' <<<"${queue_q}")"
  assert_jq "${queue_q}" '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) == 0)] | length >= 1)' \
    "eval_human_queue_size == 0 under naive protocol"

  fault_q="$(prom_query "${prom_url}" 'eval_drill_fault{fault="judge_naive_protocol"}')"
  echo "eval_drill_fault: $(jq -c '.data.result' <<<"${fault_q}")"
  assert_jq "${fault_q}" '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) == 1)] | length >= 1)' \
    "eval_drill_fault{fault=\"judge_naive_protocol\"} == 1"

  stop_pid "${prom_pid}"
  echo "PASS: D2 k3d reproduce verified naive protocol hides bias."
}

d2_k3d_fix() {
  echo "--- [D2/k3d/fix] Enabling EVAL_JUDGE_PROTOCOL=swap under position-bias ---"
  k3d_set_env EVAL_JUDGE_MODE=position-bias EVAL_JUDGE_PROTOCOL=swap
  k3d_wait_rollout
  sleep 20

  local prom_port prom_pid prom_url
  prom_port="$(alloc_port)"
  prom_pid="$(k3d_start_prom_pf "${prom_port}")"
  prom_url="http://127.0.0.1:${prom_port}"

  local queue_q gate_q
  queue_q="$(wait_prom_jq "${prom_url}" 'eval_human_queue_size' \
    '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) >= 1)] | length >= 1)')"
  echo "eval_human_queue_size: $(jq -c '.data.result' <<<"${queue_q}")"

  gate_q="$(prom_query "${prom_url}" 'eval_gate_status')"
  echo "eval_gate_status: $(jq -c '.data.result' <<<"${gate_q}")"
  assert_jq "${gate_q}" '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) == 0)] | length >= 1)' \
    "eval_gate_status == 0 when biased judge is queued under swap protocol"

  stop_pid "${prom_pid}"

  echo "Restoring EVAL_JUDGE_MODE=fair..."
  k3d_set_env EVAL_JUDGE_MODE=fair EVAL_JUDGE_PROTOCOL=swap
  k3d_wait_rollout
  k3d_mark_clean
  echo "PASS: D2 k3d fix verified swap protocol flags biased judge and restored fair mode."
}

run_d2() {
  if [[ "${MODE}" == "local" ]]; then
    if [[ "${PHASE}" == "reproduce" || "${PHASE}" == "both" ]]; then d2_local_reproduce; fi
    if [[ "${PHASE}" == "fix" || "${PHASE}" == "both" ]]; then d2_local_fix; fi
  else
    if [[ "${PHASE}" == "reproduce" || "${PHASE}" == "both" ]]; then d2_k3d_reproduce; fi
    if [[ "${PHASE}" == "fix" || "${PHASE}" == "both" ]]; then d2_k3d_fix; fi
  fi
}

run_drill_main run_d2
