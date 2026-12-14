#!/usr/bin/env bash
set -euo pipefail

NAMESPACE="${NAMESPACE:-n8n}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
WORKFLOW_FILE="${REPO_ROOT}/workflows/support-classifier.json"
WORKFLOW_ID="evalSupportClassifier01"
LOCAL_PORT="${LOCAL_PORT:-15679}"
CASES="${CASES:-${REPO_ROOT}/datasets/golden.jsonl}"
USE_TSX="${USE_TSX:-0}"
KUBECTL_BIN="${KUBECTL_BIN:-kubectl}"

WORK_DIR="$(mktemp -d "${REPO_ROOT}/tmp-n8n-live.XXXXXX")"
PF_PID=""
MAIN_POD=""
WORKFLOW_IMPORTED=0

if [[ "${USE_TSX}" == "1" ]]; then
  CLI=("${REPO_ROOT}/node_modules/.bin/tsx" "${REPO_ROOT}/src/cli.ts")
else
  CLI=(node "${REPO_ROOT}/dist/cli.js")
fi

stop_port_forward() {
  if [[ -n "${PF_PID}" ]] && kill -0 "${PF_PID}" 2>/dev/null; then
    kill "${PF_PID}" 2>/dev/null || true
    wait "${PF_PID}" 2>/dev/null || true
  fi
  PF_PID=""
}

# shellcheck disable=SC2329
cleanup() {
  local orig_rc=$?
  trap - EXIT INT TERM
  set +e

  local cleanup_rc=0
  stop_port_forward

  if [[ "${WORKFLOW_IMPORTED}" -eq 1 && -n "${MAIN_POD}" ]]; then
    local unpub_err="" update_err="" active_list="" list_rc=0
    if ! unpub_err="$("${KUBECTL_BIN}" exec -n "${NAMESPACE}" "${MAIN_POD}" -c n8n-main -- \
      env NODE_OPTIONS="--max-old-space-size=256" n8n unpublish:workflow --id="${WORKFLOW_ID}" 2>&1)"; then
      echo "WARN: n8n unpublish:workflow failed for ${WORKFLOW_ID}: ${unpub_err}" >&2
      if ! update_err="$("${KUBECTL_BIN}" exec -n "${NAMESPACE}" "${MAIN_POD}" -c n8n-main -- \
        env NODE_OPTIONS="--max-old-space-size=256" n8n update:workflow --id="${WORKFLOW_ID}" --active=false 2>&1)"; then
        echo "ERROR: fallback n8n update:workflow --active=false also failed for ${WORKFLOW_ID}: ${update_err}" >&2
        cleanup_rc=1
      fi
    fi

    active_list="$("${KUBECTL_BIN}" exec -n "${NAMESPACE}" "${MAIN_POD}" -c n8n-main -- \
      env NODE_OPTIONS="--max-old-space-size=256" n8n list:workflow --active=true 2>&1)"
    list_rc=$?
    if [[ "${list_rc}" -ne 0 ]]; then
      echo "ERROR: failed to verify inactive workflow state via n8n list:workflow --active=true: ${active_list}" >&2
      cleanup_rc=1
    elif grep -Eq "(^|[[:space:]|])${WORKFLOW_ID}([[:space:]|]|$)" <<<"${active_list}"; then
      echo "ERROR: workflow ${WORKFLOW_ID} is still active after cleanup" >&2
      cleanup_rc=1
    fi
  fi

  if [[ -n "${MAIN_POD}" ]]; then
    local rm_err=""
    if ! rm_err="$("${KUBECTL_BIN}" exec -n "${NAMESPACE}" "${MAIN_POD}" -c n8n-main -- rm -f /tmp/eval-support-classifier.json 2>&1)"; then
      echo "WARN: failed to remove /tmp/eval-support-classifier.json from ${MAIN_POD}: ${rm_err}" >&2
    fi
  fi

  if [[ -n "${WORK_DIR}" && -d "${WORK_DIR}" ]]; then
    rm -r "${WORK_DIR}"
  fi

  if [[ "${orig_rc}" -ne 0 ]]; then
    exit "${orig_rc}"
  fi
  if [[ "${cleanup_rc}" -ne 0 ]]; then
    exit "${cleanup_rc}"
  fi
  exit 0
}
trap cleanup EXIT INT TERM

if [[ ! -f "${WORKFLOW_FILE}" ]]; then
  echo "FAIL: workflow file not found at ${WORKFLOW_FILE}" >&2
  exit 1
fi

if [[ ! -f "${CASES}" ]]; then
  echo "FAIL: cases file not found at ${CASES}" >&2
  exit 1
fi

find_main_pod() {
  # Pick a Running pod that is NOT terminating: right after `rollout restart` the old pod still reports phase
  # Running (with a deletionTimestamp) and exec/cleanup against it fails once it is gone (found live, 11 Dec).
  MAIN_POD=""
  for _ in $(seq 1 60); do
    MAIN_POD="$("${KUBECTL_BIN}" get pods -n "${NAMESPACE}" -l app.kubernetes.io/component=main --field-selector=status.phase=Running \
      -o jsonpath='{range .items[*]}{.metadata.name} {.metadata.deletionTimestamp}{"\n"}{end}' | awk 'NF==1 {print $1; exit}')"
    [[ -n "${MAIN_POD}" ]] && break
    sleep 2
  done
  if [[ -z "${MAIN_POD}" ]]; then
    echo "FAIL: no running n8n-main pod found in namespace '${NAMESPACE}'" >&2
    exit 1
  fi
}

echo "=== Waiting for deployment/n8n-main in namespace '${NAMESPACE}' ==="
"${KUBECTL_BIN}" rollout status deployment/n8n-main -n "${NAMESPACE}" --timeout=180s
find_main_pod
echo "Using main pod: ${MAIN_POD}"

echo "=== Copying, importing, and publishing ${WORKFLOW_FILE} ==="
"${KUBECTL_BIN}" cp "${WORKFLOW_FILE}" "${NAMESPACE}/${MAIN_POD}:/tmp/eval-support-classifier.json" -c n8n-main
"${KUBECTL_BIN}" exec -n "${NAMESPACE}" "${MAIN_POD}" -c n8n-main -- \
  env NODE_OPTIONS="--max-old-space-size=256" n8n import:workflow --input=/tmp/eval-support-classifier.json
WORKFLOW_IMPORTED=1
"${KUBECTL_BIN}" exec -n "${NAMESPACE}" "${MAIN_POD}" -c n8n-main -- rm -f /tmp/eval-support-classifier.json
"${KUBECTL_BIN}" exec -n "${NAMESPACE}" "${MAIN_POD}" -c n8n-main -- \
  env NODE_OPTIONS="--max-old-space-size=256" n8n publish:workflow --id="${WORKFLOW_ID}"

start_port_forward() {
  stop_port_forward
  "${KUBECTL_BIN}" port-forward -n "${NAMESPACE}" svc/n8n-main "${LOCAL_PORT}:5678" >"${WORK_DIR}/port-forward.log" 2>&1 &
  PF_PID=$!
  for _ in $(seq 1 30); do
    if curl -sf "http://127.0.0.1:${LOCAL_PORT}/healthz" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "FAIL: timed out waiting for port-forward on :${LOCAL_PORT}" >&2
  cat "${WORK_DIR}/port-forward.log" >&2 || true
  return 1
}

probe_webhook() {
  local resp_file="${WORK_DIR}/probe-resp.json"
  local code
  code="$(curl -s -o "${resp_file}" -w "%{http_code}" -X POST "http://127.0.0.1:${LOCAL_PORT}/webhook/eval-support-classifier" \
    -H "Content-Type: application/json" \
    -d '{"input":"I was charged twice on my latest invoice.","case_id":"probe"}')"
  echo "Webhook probe HTTP status: ${code}"
  if [[ "${code}" == "200" ]]; then
    return 0
  fi
  cat "${resp_file}" >&2 || true
  return 1
}

echo "=== Probing live webhook /webhook/eval-support-classifier ==="
start_port_forward
if ! probe_webhook; then
  echo "Webhook not yet mounted; restarting deployment/n8n-main so published routes register..."
  stop_port_forward
  "${KUBECTL_BIN}" rollout restart deployment/n8n-main -n "${NAMESPACE}"
  "${KUBECTL_BIN}" rollout status deployment/n8n-main -n "${NAMESPACE}" --timeout=180s
  find_main_pod
  start_port_forward
  probe_webhook || {
    echo "FAIL: /webhook/eval-support-classifier still failed after n8n-main restart" >&2
    exit 1
  }
fi

echo "=== Running eval against live n8n webhook ==="
"${CLI[@]}" run \
  --cases "${CASES}" \
  --endpoint "http://127.0.0.1:${LOCAL_PORT}/webhook/eval-support-classifier" \
  --out "${WORK_DIR}/run"

"${CLI[@]}" grade \
  --cases "${CASES}" \
  --outputs "${WORK_DIR}/run/outputs.jsonl" \
  --out "${WORK_DIR}/report.json" \
  --min-pass-rate 1.0

node -e '
  const fs = require("node:fs");
  const report = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const run = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  console.log(
    "PASS: n8n-live-check pass_rate=" +
      report.summary.pass_rate +
      " (" +
      report.summary.passed +
      "/" +
      report.summary.total +
      ") p95=" +
      run.latency_ms.p95 +
      "ms"
  );
' "${WORK_DIR}/report.json" "${WORK_DIR}/run/run.json"
