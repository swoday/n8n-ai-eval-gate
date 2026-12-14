#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
mkdir -p "${REPO_ROOT}/evidence"

EVAL_NAMESPACE="${EVAL_NAMESPACE:-eval-gate}"
JAEGER_LOCAL_PORT="${JAEGER_LOCAL_PORT:-16686}"
SERVICE_NAME="${SERVICE_NAME:-n8n-ai-eval-gate}"
EVID_DATE="${EVID_DATE:-$(date +%F)}"
OUT_FILE="${REPO_ROOT}/evidence/${EVID_DATE}-o04-otel-jaeger.txt"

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
  kubectl port-forward --address 127.0.0.1 -n "${EVAL_NAMESPACE}" \
    svc/jaeger "${JAEGER_LOCAL_PORT}:16686" \
    </dev/null >"${PF_LOG}" 2>&1 &
  local pf_pid=$!
  echo "${pf_pid}" >>"${PF_PIDS_FILE}"

  local attempt
  for attempt in $(seq 1 30); do
    if ! kill -0 "${pf_pid}" 2>/dev/null; then
      echo "FAIL: port-forward for svc/jaeger exited prematurely" >&2
      cat "${PF_LOG}" >&2 || true
      return 1
    fi
    if curl -sf "http://127.0.0.1:${JAEGER_LOCAL_PORT}/api/services" >/dev/null 2>&1; then
      echo "Jaeger port-forward ready on attempt ${attempt}/30."
      return 0
    fi
    sleep 1
  done

  echo "FAIL: timed out waiting for svc/jaeger port-forward on 127.0.0.1:${JAEGER_LOCAL_PORT}" >&2
  cat "${PF_LOG}" >&2 || true
  return 1
}

run_test() {
  echo "=== o04-otel-jaeger: $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="

  echo ""
  echo "--- [1/3] Checking deploy/otel-collector logs for received traces/spans ---"
  local otel_logs=""
  local attempt
  local logs_ok=0
  for attempt in $(seq 1 20); do
    otel_logs="$(kubectl -n "${EVAL_NAMESPACE}" logs deploy/otel-collector --tail=200 2>/dev/null || true)"
    if grep -Eqi '(Traces|ResourceSpans|resource spans|"spans":)' <<<"${otel_logs}"; then
      logs_ok=1
      echo "OTel collector trace log entries found on attempt ${attempt}/20."
      break
    fi
    sleep 3
  done

  if [[ "${logs_ok}" -ne 1 ]]; then
    echo "FAIL: no trace/span entries found in deploy/otel-collector logs" >&2
    printf '%s\n' "${otel_logs}" >&2
    return 1
  fi
  grep -Ei '(Traces|ResourceSpans|resource spans|"spans":)' <<<"${otel_logs}" | tail -n 10

  echo ""
  echo "--- [2/3] Starting port-forward for svc/jaeger (127.0.0.1:${JAEGER_LOCAL_PORT}:16686) ---"
  start_port_forward

  local base_url="http://127.0.0.1:${JAEGER_LOCAL_PORT}"
  local services_json=""
  local service_found=0

  echo "Polling GET /api/services for ${SERVICE_NAME} (up to 60s)..."
  for attempt in $(seq 1 20); do
    services_json="$(curl -sf "${base_url}/api/services" || true)"
    if [[ -n "${services_json}" ]] && jq -e --arg svc "${SERVICE_NAME}" '(.data // []) | index($svc) != null' <<<"${services_json}" >/dev/null 2>&1; then
      service_found=1
      echo "Service ${SERVICE_NAME} registered in Jaeger on attempt ${attempt}/20."
      break
    fi
    sleep 3
  done

  if [[ -n "${services_json}" ]]; then
    jq '.' <<<"${services_json}"
  fi
  if [[ "${service_found}" -ne 1 ]]; then
    echo "FAIL: service ${SERVICE_NAME} not found in Jaeger /api/services within 60s" >&2
    return 1
  fi

  echo ""
  echo "--- [3/3] Querying GET /api/traces?service=${SERVICE_NAME}&limit=5 ---"
  local traces_json
  traces_json="$(curl -sf "${base_url}/api/traces?service=${SERVICE_NAME}&limit=5")"
  if ! jq -e '(.data // []) | length >= 1' <<<"${traces_json}" >/dev/null; then
    echo "FAIL: expected >=1 trace for service ${SERVICE_NAME} in Jaeger" >&2
    jq '.' <<<"${traces_json}" >&2 || true
    return 1
  fi

  local trace_count
  trace_count="$(jq '.data | length' <<<"${traces_json}")"
  echo "Found ${trace_count} trace(s) for ${SERVICE_NAME}:"
  jq -r '.data[] | "  traceID=\(.traceID) spans=\(.spans | length) rootOp=\(.spans[0].operationName // "?")"' <<<"${traces_json}"

  echo ""
  echo "PASS: o04-otel-jaeger verified OTel collector trace ingestion and >=1 Jaeger trace for ${SERVICE_NAME}"
}

run_test 2>&1 | tee "${OUT_FILE}"
