#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
mkdir -p "${REPO_ROOT}/evidence"

MONITORING_NAMESPACE="${MONITORING_NAMESPACE:-monitoring}"
EVAL_NAMESPACE="${EVAL_NAMESPACE:-eval-gate}"
PROM_LOCAL_PORT="${PROM_LOCAL_PORT:-19091}"
EVID_DATE="${EVID_DATE:-$(date +%F)}"
OUT_FILE="${REPO_ROOT}/evidence/${EVID_DATE}-o01-prometheus-target.txt"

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

run_test() {
  echo "=== o01-prometheus-target: $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="
  echo "Starting port-forward for svc/kp-stack-prometheus (127.0.0.1:${PROM_LOCAL_PORT}:9090)..."
  start_port_forward

  local base_url="http://127.0.0.1:${PROM_LOCAL_PORT}"
  local targets_json=""
  local targets_ready=0

  echo ""
  echo "--- Polling Prometheus /api/v1/targets for eval-gate (namespace=${EVAL_NAMESPACE}, up to 120s) ---"
  local attempt
  for attempt in $(seq 1 40); do
    if targets_json="$(curl -sf "${base_url}/api/v1/targets")"; then
      if jq -e --arg ns "${EVAL_NAMESPACE}" '
        (.status == "success") and
        ([.data.activeTargets[]?
          | select(.labels.namespace == $ns and ((.labels.service // .labels.job // "") | test("eval-gate")))
          | select(.health == "up")] | length >= 1)
      ' <<<"${targets_json}" >/dev/null; then
        targets_ready=1
        echo "Target eval-gate ready on poll attempt ${attempt}/40."
        break
      fi
    fi
    sleep 3
  done

  if [[ -z "${targets_json}" ]]; then
    echo "FAIL: unable to fetch ${base_url}/api/v1/targets" >&2
    return 1
  fi

  jq -r --arg ns "${EVAL_NAMESPACE}" '
    [.data.activeTargets[]? | select(.labels.namespace == $ns)] as $targets |
    "Found \($targets | length) active target(s) in namespace=\($ns):",
    ($targets[] | ({
      health: .health,
      scrapeUrl: .scrapeUrl,
      lastScrape: .lastScrape,
      lastError: .lastError,
      labels: .labels
    } | tojson))
  ' <<<"${targets_json}"

  if [[ "${targets_ready}" -ne 1 ]]; then
    echo "FAIL: eval-gate target did not reach health==up within 120s" >&2
    return 1
  fi

  echo ""
  echo "--- Querying up{namespace=\"${EVAL_NAMESPACE}\"} ---"
  local up_query_json
  up_query_json="$(curl -sf -G --data-urlencode "query=up{namespace=\"${EVAL_NAMESPACE}\"}" "${base_url}/api/v1/query")"
  jq '.' <<<"${up_query_json}"

  if ! jq -e '
    (.status == "success") and
    ([.data.result[]? | select((.value[1] // "") == "1")] | length >= 1)
  ' <<<"${up_query_json}" >/dev/null; then
    echo "FAIL: expected up{namespace=\"${EVAL_NAMESPACE}\"} == 1 with >=1 series" >&2
    return 1
  fi

  echo ""
  echo "PASS: o01-prometheus-target verified eval-gate Prometheus target health==up and up{namespace=\"${EVAL_NAMESPACE}\"}==1"
}

run_test 2>&1 | tee "${OUT_FILE}"
