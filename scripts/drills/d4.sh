#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/lib.sh"

drill_init 4 "Provider outage timeouts and retry storm"

d4_local_reproduce() {
  echo "--- [D4/local/reproduce] Running outage scenario with retry-policy=storm ---"
  local otlp_port otlp_pid mock_port mock_pid otlp_endpoint
  otlp_port="$(alloc_port)"
  otlp_pid="$(start_local_otlp_collector "${otlp_port}" "${WORK_DIR}/repro-traces.json" "${WORK_DIR}/repro-otlp.log")"
  otlp_endpoint="http://127.0.0.1:${otlp_port}"

  mock_port="$(alloc_port)"
  mock_pid="$(start_local_mock "${mock_port}" "outage" "0" "${otlp_endpoint}" "${WORK_DIR}/repro-mock.log")"

  OTEL_EXPORTER_OTLP_ENDPOINT="${otlp_endpoint}" \
    "${CLI[@]}" run \
    --cases datasets/golden.jsonl \
    --endpoint "http://127.0.0.1:${mock_port}/v1/respond" \
    --retry-policy storm \
    --out "${WORK_DIR}/repro-run" \
    2>"${WORK_DIR}/repro-run.err"

  sleep 0.3
  stop_pid "${mock_pid}"
  stop_pid "${otlp_pid}"

  cat "${WORK_DIR}/repro-run.err"
  cat "${WORK_DIR}/repro-run/run.json"

  assert_file_contains "${WORK_DIR}/repro-run.err" \
    "DRILL FAULT ACTIVE: retry_storm" \
    "runner logged retry_storm drill fault"

  assert_jq "${WORK_DIR}/repro-run/run.json" \
    '.circuit_opened == false and .attempts.retries > 0 and .attempts.total > 40 and .cost_usd > 0.005' \
    "storm run has circuit_opened=false, retries>0, total attempts>>20, cost_usd>0.005"

  local gen_spans
  gen_spans="$(jq '[.[].resourceSpans[]?.scopeSpans[]?.spans[]? | select(.name == "gen_ai.chat")] | length' "${WORK_DIR}/repro-traces.json")"
  echo "Captured OTLP gen_ai.chat spans during retry storm: ${gen_spans}"
  if [[ "${gen_spans}" -le 20 ]]; then
    echo "FAIL: expected >20 gen_ai.chat spans during retry storm, got ${gen_spans}" >&2
    return 1
  fi

  echo "PASS: D4 local reproduce verified retry storm amplifies attempts, cost, and OTLP spans."
}

d4_local_fix() {
  echo "--- [D4/local/fix] Running outage scenario with retry-policy=safe and max-run-cost-usd=0.01 ---"
  local mock_port mock_pid
  mock_port="$(alloc_port)"
  mock_pid="$(start_local_mock "${mock_port}" "outage" "0" "" "${WORK_DIR}/fix-mock.log")"

  "${CLI[@]}" run \
    --cases datasets/golden.jsonl \
    --endpoint "http://127.0.0.1:${mock_port}/v1/respond" \
    --retry-policy safe \
    --max-run-cost-usd 0.01 \
    --out "${WORK_DIR}/fix-run" \
    2>"${WORK_DIR}/fix-run.err"

  stop_pid "${mock_pid}"
  cat "${WORK_DIR}/fix-run/run.json"

  assert_jq "${WORK_DIR}/fix-run/run.json" \
    '(.circuit_opened == true or .budget_exceeded == true) and .cost_usd <= 0.01 and .attempts.retries <= 40' \
    "safe run opened circuit or hit budget cap <= 0.01 with bounded retries"

  if [[ -f "${WORK_DIR}/repro-run/run.json" ]]; then
    local storm_cost safe_cost
    storm_cost="$(jq '.cost_usd' "${WORK_DIR}/repro-run/run.json")"
    safe_cost="$(jq '.cost_usd' "${WORK_DIR}/fix-run/run.json")"
    echo "Cost comparison: storm=\$${storm_cost} vs safe=\$${safe_cost}"
    node -e '
      const storm = Number(process.argv[1]);
      const safe = Number(process.argv[2]);
      if (!(safe < storm)) {
        throw new Error("Expected safe cost (" + safe + ") < storm cost (" + storm + ")");
      }
    ' "${storm_cost}" "${safe_cost}"
  fi

  echo "PASS: D4 local fix verified safe retry policy bounds cost and trips circuit breaker/budget."
}

d4_k3d_reproduce() {
  echo "--- [D4/k3d/reproduce] Injecting EVAL_SCENARIO=outage EVAL_RETRY_POLICY=storm ---"
  k3d_set_env EVAL_SCENARIO=outage EVAL_RETRY_POLICY=storm
  k3d_wait_rollout
  sleep 75

  local prom_port prom_pid prom_url jaeger_port jaeger_pid jaeger_url
  prom_port="$(alloc_port)"
  prom_pid="$(k3d_start_prom_pf "${prom_port}")"
  prom_url="http://127.0.0.1:${prom_port}"

  local cost_q retries_q circuit_q alerts_json
  cost_q="$(wait_prom_jq "${prom_url}" 'eval_run_cost_usd{scenario="outage"}' \
    '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) > 0.005)] | length >= 1)')"
  echo "eval_run_cost_usd: $(jq -c '.data.result' <<<"${cost_q}")"

  retries_q="$(prom_query "${prom_url}" 'rate(eval_retries_total{scenario="outage"}[2m])')"
  echo "rate(eval_retries_total[2m]): $(jq -c '.data.result' <<<"${retries_q}")"

  circuit_q="$(prom_query "${prom_url}" 'eval_circuit_state{scenario="outage"}')"
  echo "eval_circuit_state: $(jq -c '.data.result' <<<"${circuit_q}")"
  assert_jq "${circuit_q}" '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) == 0)] | length >= 1)' \
    "eval_circuit_state == 0 under retry storm"

  local alert_ok=0 _
  for _ in $(seq 1 15); do
    alerts_json="$(prom_alerts "${prom_url}" || true)"
    if [[ -n "${alerts_json}" ]] && jq -e '
      .status == "success" and
      ([.data.alerts[]? | select((.labels.alertname == "EvalRunCostHigh" or .labels.alertname == "EvalRetryStorm") and (.state == "firing" or .state == "pending"))] | length >= 1)
    ' <<<"${alerts_json}" >/dev/null 2>&1; then
      alert_ok=1
      jq '[.data.alerts[]? | select(.labels.alertname == "EvalRunCostHigh" or .labels.alertname == "EvalRetryStorm") | {alertname: .labels.alertname, state: .state}]' <<<"${alerts_json}"
      break
    fi
    sleep 5
  done
  stop_pid "${prom_pid}"
  if [[ "${alert_ok}" -ne 1 ]]; then
    echo "FAIL: expected EvalRunCostHigh or EvalRetryStorm alert in Prometheus" >&2
    return 1
  fi

  jaeger_port="$(alloc_port)"
  jaeger_pid="$(k3d_start_jaeger_pf "${jaeger_port}")"
  jaeger_url="http://127.0.0.1:${jaeger_port}"

  local traces_json retry_spans
  traces_json="$(jaeger_traces "${jaeger_url}" "n8n-ai-eval-gate" 5)"
  retry_spans="$(jq '[.data[]?.spans[]? | select(.operationName == "gen_ai.chat")] | length' <<<"${traces_json}")"
  echo "Jaeger n8n-ai-eval-gate gen_ai.chat spans in last 5 traces: ${retry_spans}"
  stop_pid "${jaeger_pid}"

  if [[ "${retry_spans}" -le 1 ]]; then
    echo "FAIL: expected multiple gen_ai.chat attempt spans in Jaeger, got ${retry_spans}" >&2
    return 1
  fi

  echo "PASS: D4 k3d reproduce verified storm cost/retries, alerts, and Jaeger retry spans."
}

d4_k3d_fix() {
  echo "--- [D4/k3d/fix] Setting EVAL_RETRY_POLICY=safe under outage, then restoring baseline ---"
  k3d_set_env EVAL_SCENARIO=outage EVAL_RETRY_POLICY=safe
  k3d_wait_rollout
  sleep 25

  local prom_port prom_pid prom_url
  prom_port="$(alloc_port)"
  prom_pid="$(k3d_start_prom_pf "${prom_port}")"
  prom_url="http://127.0.0.1:${prom_port}"

  local circuit_q cost_q
  circuit_q="$(wait_prom_jq "${prom_url}" 'eval_circuit_state{scenario="outage"}' \
    '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) == 1)] | length >= 1)')"
  echo "eval_circuit_state: $(jq -c '.data.result' <<<"${circuit_q}")"

  cost_q="$(prom_query "${prom_url}" 'eval_run_cost_usd{scenario="outage"}')"
  echo "eval_run_cost_usd: $(jq -c '.data.result' <<<"${cost_q}")"
  assert_jq "${cost_q}" '.status == "success" and ([.data.result[]? | select((.value[1] | tonumber) <= 0.01)] | length >= 1)' \
    "eval_run_cost_usd <= 0.01 under safe retry policy"

  stop_pid "${prom_pid}"

  echo "Restoring EVAL_SCENARIO=baseline..."
  k3d_set_env EVAL_SCENARIO=baseline EVAL_RETRY_POLICY=safe
  k3d_wait_rollout
  k3d_mark_clean
  echo "PASS: D4 k3d fix verified breaker opened, bounded cost, and baseline restored."
}

run_d4() {
  if [[ "${MODE}" == "local" ]]; then
    if [[ "${PHASE}" == "reproduce" || "${PHASE}" == "both" ]]; then d4_local_reproduce; fi
    if [[ "${PHASE}" == "fix" || "${PHASE}" == "both" ]]; then d4_local_fix; fi
  else
    if [[ "${PHASE}" == "reproduce" || "${PHASE}" == "both" ]]; then d4_k3d_reproduce; fi
    if [[ "${PHASE}" == "fix" || "${PHASE}" == "both" ]]; then d4_k3d_fix; fi
  fi
}

run_drill_main run_d4
