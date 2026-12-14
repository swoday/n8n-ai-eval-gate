#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
mkdir -p "${REPO_ROOT}/evidence"

MONITORING_NAMESPACE="${MONITORING_NAMESPACE:-monitoring}"
PROM_LOCAL_PORT="${PROM_LOCAL_PORT:-19092}"
EVID_DATE="${EVID_DATE:-$(date +%F)}"
OUT_FILE="${REPO_ROOT}/evidence/${EVID_DATE}-o02-eval-metrics.txt"

METRICS=(
  eval_pass_rate
  eval_cost_usd
  eval_tokens_total
  eval_latency_seconds_bucket
  eval_latency_seconds_sum
  eval_latency_seconds_count
  eval_judge_verdicts_total
  eval_human_queue_size
  eval_gate_status
  eval_runs_total
)

PF_PIDS_FILE="$(mktemp)"
PF_LOG="$(mktemp)"

cleanup() {
  if [[ -f "${PF_PIDS_FILE}" ]]; then
    while IFS= read -r pid; do
      if [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null; then
        kill "${pid}" 2>/dev/null || true
      fi
    done <"${PF_PIDS_FILE}"
    rm -f "${PF_PIDS_FILE}"
  fi
  rm -f "${PF_LOG}"
}
trap cleanup EXIT INT TERM

start_port_forward() {
  kubectl port-forward --address 127.0.0.1 -n "${MONITORING_NAMESPACE}" \
    svc/kp-stack-prometheus "${PROM_LOCAL_PORT}:9090" \
    </dev/null >"${PF_LOG}" 2>&1 &
  local pf_pid=$!
  echo "${pf_pid}" >>"${PF_PIDS_FILE}"

  local attempt
  for attempt in $(seq 1 30); do
    if ! kill -0 "${pf_pid}" 2>/dev/null; then
      echo "FAIL: port-forward for svc/kp-stack-prometheus exited prematurely" >&2
      cat "${PF_LOG}" >&2 || true
      return 1
    fi
    if curl -sf "http://127.0.0.1:${PROM_LOCAL_PORT}/-/ready" >/dev/null 2>&1; then
      echo "Prometheus port-forward ready on attempt ${attempt}/30."
      return 0
    fi
    sleep 1
  done

  echo "FAIL: timed out waiting for svc/kp-stack-prometheus port-forward on 127.0.0.1:${PROM_LOCAL_PORT}" >&2
  cat "${PF_LOG}" >&2 || true
  return 1
}

query_metric_ready() {
  local base_url="$1"
  local metric="$2"
  local resp
  resp="$(curl -sf -G --data-urlencode "query=${metric}" "${base_url}/api/v1/query" 2>/dev/null || true)"
  [[ -n "${resp}" ]] || return 1
  jq -e '(.status == "success") and ((.data.result // []) | length >= 1)' <<<"${resp}" >/dev/null 2>&1
}

run_test() {
  echo "=== o02-eval-metrics: $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="
  echo "Starting port-forward for svc/kp-stack-prometheus (127.0.0.1:${PROM_LOCAL_PORT}:9090)..."
  start_port_forward

  local base_url="http://127.0.0.1:${PROM_LOCAL_PORT}"
  local all_ready=0
  local attempt
  local metric

  echo ""
  echo "--- Polling Prometheus /api/v1/query for all 10 eval_* series (up to 120s) ---"
  for attempt in $(seq 1 40); do
    local missing=0
    for metric in "${METRICS[@]}"; do
      if ! query_metric_ready "${base_url}" "${metric}"; then
        missing=$((missing + 1))
      fi
    done
    if [[ "${missing}" -eq 0 ]]; then
      all_ready=1
      echo "All ${#METRICS[@]} eval metrics populated on poll attempt ${attempt}/40."
      break
    fi
    sleep 3
  done

  echo ""
  echo "--- Metric query results ---"
  local failed=0
  for metric in "${METRICS[@]}"; do
    local resp
    resp="$(curl -sf -G --data-urlencode "query=${metric}" "${base_url}/api/v1/query" || true)"
    if [[ -n "${resp}" ]] && jq -e '(.status == "success") and ((.data.result // []) | length >= 1)' <<<"${resp}" >/dev/null 2>&1; then
      local count
      count="$(jq '.data.result | length' <<<"${resp}")"
      echo ">> ${metric}: OK (series=${count})"
      jq -r '.data.result[:3][] | "   \(.metric | tojson) => \(.value[1])"' <<<"${resp}"
    else
      echo ">> ${metric}: MISSING" >&2
      failed=$((failed + 1))
    fi
  done

  if [[ "${all_ready}" -ne 1 || "${failed}" -ne 0 ]]; then
    echo "FAIL: ${failed} of ${#METRICS[@]} required eval metrics missing or empty" >&2
    return 1
  fi

  echo ""
  echo "PASS: o02-eval-metrics verified all ${#METRICS[@]} eval_* series present in Prometheus"
}

run_test 2>&1 | tee "${OUT_FILE}"
