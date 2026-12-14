#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/lib.sh"

drill_init 5 "Trace gap (sub-workflow span missing context)"

d5_local_reproduce() {
  echo "--- [D5/local/reproduce] Running mock-provider with MOCK_DROP_SUBWORKFLOW_CONTEXT=1 ---"
  local otlp_port otlp_pid mock_port mock_pid otlp_endpoint
  otlp_port="$(alloc_port)"
  otlp_pid="$(start_local_otlp_collector "${otlp_port}" "${WORK_DIR}/repro-traces.json" "${WORK_DIR}/repro-otlp.log")"
  otlp_endpoint="http://127.0.0.1:${otlp_port}"

  mock_port="$(alloc_port)"
  mock_pid="$(start_local_mock "${mock_port}" "baseline" "1" "${otlp_endpoint}" "${WORK_DIR}/repro-mock.log")"

  OTEL_EXPORTER_OTLP_ENDPOINT="${otlp_endpoint}" \
    "${CLI[@]}" run \
    --cases datasets/golden.jsonl \
    --endpoint "http://127.0.0.1:${mock_port}/v1/respond" \
    --out "${WORK_DIR}/repro-run"

  sleep 0.5
  stop_pid "${mock_pid}"
  stop_pid "${otlp_pid}"

  cat "${WORK_DIR}/repro-mock.log"
  assert_file_contains "${WORK_DIR}/repro-mock.log" \
    "DRILL FAULT ACTIVE: drop_subworkflow_context" \
    "mock-provider logged drop_subworkflow_context drill fault"

  node "${REPO_ROOT}/scripts/drills/trace-check.mjs" \
    --input "${WORK_DIR}/repro-traces.json" \
    --expect-orphan

  node "${REPO_ROOT}/scripts/drills/trace-check.mjs" \
    --input "${WORK_DIR}/repro-traces.json" \
    --expect-orphan \
    --json >"${WORK_DIR}/repro-trace-report.json"

  assert_jq "${WORK_DIR}/repro-trace-report.json" \
    '.subworkflow_orphan > 0 and (.orphan_traces | length) > 0 and .all_subworkflow_linked == false' \
    "trace-check confirmed orphan sub-workflow spans and all_subworkflow_linked == false"

  echo "PASS: D5 local reproduce detected orphan sub-workflow traces."
}

d5_local_fix() {
  echo "--- [D5/local/fix] Running mock-provider with traceparent propagation restored ---"
  local otlp_port otlp_pid mock_port mock_pid otlp_endpoint
  otlp_port="$(alloc_port)"
  otlp_pid="$(start_local_otlp_collector "${otlp_port}" "${WORK_DIR}/fix-traces.json" "${WORK_DIR}/fix-otlp.log")"
  otlp_endpoint="http://127.0.0.1:${otlp_port}"

  mock_port="$(alloc_port)"
  mock_pid="$(start_local_mock "${mock_port}" "baseline" "0" "${otlp_endpoint}" "${WORK_DIR}/fix-mock.log")"

  OTEL_EXPORTER_OTLP_ENDPOINT="${otlp_endpoint}" \
    "${CLI[@]}" run \
    --cases datasets/golden.jsonl \
    --endpoint "http://127.0.0.1:${mock_port}/v1/respond" \
    --out "${WORK_DIR}/fix-run"

  sleep 0.5
  stop_pid "${mock_pid}"
  stop_pid "${otlp_pid}"

  node "${REPO_ROOT}/scripts/drills/trace-check.mjs" \
    --input "${WORK_DIR}/fix-traces.json" \
    --expect-linked

  node "${REPO_ROOT}/scripts/drills/trace-check.mjs" \
    --input "${WORK_DIR}/fix-traces.json" \
    --expect-linked \
    --json >"${WORK_DIR}/fix-trace-report.json"

  assert_jq "${WORK_DIR}/fix-trace-report.json" \
    '.subworkflow_orphan == 0 and .subworkflow_linked > 0 and .all_subworkflow_linked == true' \
    "trace-check confirmed subworkflow_orphan == 0 and all_subworkflow_linked == true"

  echo "PASS: D5 local fix verified all sub-workflow spans are linked."
}

d5_k3d_reproduce() {
  echo "--- [D5/k3d/reproduce] Injecting MOCK_DROP_SUBWORKFLOW_CONTEXT=1 ---"
  k3d_set_env MOCK_DROP_SUBWORKFLOW_CONTEXT=1
  k3d_wait_rollout
  local start_us
  start_us="$(node -e 'process.stdout.write(String(Date.now() * 1000))')"
  sleep 20

  local jaeger_port jaeger_pid jaeger_url
  jaeger_port="$(alloc_port)"
  jaeger_pid="$(k3d_start_jaeger_pf "${jaeger_port}")"
  jaeger_url="http://127.0.0.1:${jaeger_port}"

  jaeger_traces "${jaeger_url}" "n8n-mock-workflow" 10 "${start_us}" >"${WORK_DIR}/repro-mock-traces.json"
  jaeger_traces "${jaeger_url}" "n8n-ai-eval-gate" 10 "${start_us}" >"${WORK_DIR}/repro-gate-traces.json"
  stop_pid "${jaeger_pid}"

  jq -s '.' "${WORK_DIR}/repro-mock-traces.json" "${WORK_DIR}/repro-gate-traces.json" \
    >"${WORK_DIR}/repro-merged-traces.json"

  node "${REPO_ROOT}/scripts/drills/trace-check.mjs" \
    --input "${WORK_DIR}/repro-merged-traces.json" \
    --expect-orphan

  echo "PASS: D5 k3d reproduce verified orphan traces in Jaeger."
}

d5_k3d_fix() {
  echo "--- [D5/k3d/fix] Unsetting MOCK_DROP_SUBWORKFLOW_CONTEXT ---"
  k3d_set_env MOCK_DROP_SUBWORKFLOW_CONTEXT-
  k3d_wait_rollout
  local start_us
  start_us="$(node -e 'process.stdout.write(String(Date.now() * 1000))')"
  sleep 20

  local jaeger_port jaeger_pid jaeger_url
  jaeger_port="$(alloc_port)"
  jaeger_pid="$(k3d_start_jaeger_pf "${jaeger_port}")"
  jaeger_url="http://127.0.0.1:${jaeger_port}"

  jaeger_traces "${jaeger_url}" "n8n-mock-workflow" 10 "${start_us}" >"${WORK_DIR}/fix-mock-traces.json"
  jaeger_traces "${jaeger_url}" "n8n-ai-eval-gate" 10 "${start_us}" >"${WORK_DIR}/fix-gate-traces.json"
  stop_pid "${jaeger_pid}"

  jq -s '.' "${WORK_DIR}/fix-mock-traces.json" "${WORK_DIR}/fix-gate-traces.json" \
    >"${WORK_DIR}/fix-merged-traces.json"

  node "${REPO_ROOT}/scripts/drills/trace-check.mjs" \
    --input "${WORK_DIR}/fix-merged-traces.json" \
    --expect-linked

  k3d_mark_clean
  echo "PASS: D5 k3d fix verified linked traces in Jaeger."
}

run_d5() {
  if [[ "${MODE}" == "local" ]]; then
    if [[ "${PHASE}" == "reproduce" || "${PHASE}" == "both" ]]; then d5_local_reproduce; fi
    if [[ "${PHASE}" == "fix" || "${PHASE}" == "both" ]]; then d5_local_fix; fi
  else
    if [[ "${PHASE}" == "reproduce" || "${PHASE}" == "both" ]]; then d5_k3d_reproduce; fi
    if [[ "${PHASE}" == "fix" || "${PHASE}" == "both" ]]; then d5_k3d_fix; fi
  fi
}

run_drill_main run_d5
