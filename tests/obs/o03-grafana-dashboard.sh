#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
mkdir -p "${REPO_ROOT}/evidence"

MONITORING_NAMESPACE="${MONITORING_NAMESPACE:-monitoring}"
GRAFANA_LOCAL_PORT="${GRAFANA_LOCAL_PORT:-13001}"
GRAFANA_USER="${GRAFANA_USER:-admin}"
GRAFANA_PASSWORD="${GRAFANA_PASSWORD:-FAKE-DEV-GRAFANA-PASSWORD}"
DASHBOARD_UID="${DASHBOARD_UID:-ai-quality}"
EVID_DATE="${EVID_DATE:-$(date +%F)}"
OUT_FILE="${REPO_ROOT}/evidence/${EVID_DATE}-o03-grafana-dashboard.txt"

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
    svc/kube-prometheus-stack-grafana "${GRAFANA_LOCAL_PORT}:80" \
    </dev/null >"${PF_LOG}" 2>&1 &
  local pf_pid=$!
  echo "${pf_pid}" >>"${PF_PIDS_FILE}"

  local attempt
  for attempt in $(seq 1 45); do
    if ! kill -0 "${pf_pid}" 2>/dev/null; then
      echo "FAIL: port-forward for svc/kube-prometheus-stack-grafana exited prematurely" >&2
      cat "${PF_LOG}" >&2 || true
      return 1
    fi
    if curl -sf "http://127.0.0.1:${GRAFANA_LOCAL_PORT}/api/health" >/dev/null 2>&1; then
      echo "Grafana port-forward ready on attempt ${attempt}/45."
      return 0
    fi
    sleep 1
  done

  echo "FAIL: timed out waiting for svc/kube-prometheus-stack-grafana port-forward on 127.0.0.1:${GRAFANA_LOCAL_PORT}" >&2
  cat "${PF_LOG}" >&2 || true
  return 1
}

HTTP_CODE=""
HTTP_BODY=""

split_http_response() {
  local raw="$1"
  HTTP_CODE="${raw##*$'\n'}"
  HTTP_BODY="${raw%$'\n'*}"
  if [[ "${HTTP_BODY}" == "${raw}" ]]; then
    HTTP_BODY=""
  fi
}

http_get() {
  local url="$1"
  local use_auth="${2:-0}"
  local -a args=(-sS -w $'\n%{http_code}')
  if [[ "${use_auth}" -eq 1 ]]; then
    args+=(-u "${GRAFANA_USER}:${GRAFANA_PASSWORD}")
  fi
  curl "${args[@]}" "${url}"
}

http_post_json() {
  local url="$1"
  local body="$2"
  curl -sS -w $'\n%{http_code}' \
    -u "${GRAFANA_USER}:${GRAFANA_PASSWORD}" \
    -H "Content-Type: application/json" \
    -X POST \
    -d "${body}" \
    "${url}"
}

query_ds_panel_target() {
  local base_url="$1"
  local ds_uid="$2"
  local title="$3"
  local ref_id="$4"
  local expr="$5"

  local payload
  payload="$(jq -n \
    --arg refId "${ref_id}" \
    --arg expr "${expr}" \
    --arg uid "${ds_uid}" \
    '{
      from: "now-15m",
      to: "now",
      queries: [
        {
          refId: $refId,
          expr: $expr,
          datasource: { type: "prometheus", uid: $uid }
        }
      ]
    }')"

  local attempt
  local raw=""
  for attempt in $(seq 1 20); do
    HTTP_CODE="000"
    HTTP_BODY=""
    if raw="$(http_post_json "${base_url}/api/ds/query" "${payload}" 2>/dev/null)"; then
      split_http_response "${raw}"
      if [[ "${HTTP_CODE}" == "200" ]]; then
        if jq -e --arg refId "${ref_id}" '
          (.results[$refId] != null) and
          ((.results[$refId].error // "") == "") and
          ((.results[$refId].frames // []) | length > 0) and
          (([.results[$refId].frames[].data.values[]? | length] | max // 0) > 0)
        ' <<<"${HTTP_BODY}" >/dev/null 2>&1; then
          local frame_count value_len
          frame_count="$(jq --arg refId "${ref_id}" '.results[$refId].frames | length' <<<"${HTTP_BODY}")"
          value_len="$(jq --arg refId "${ref_id}" '[.results[$refId].frames[].data.values[]? | length] | max // 0' <<<"${HTTP_BODY}")"
          echo ">> [${title} (${ref_id})] OK (attempt ${attempt}/20, frames=${frame_count}, points=${value_len}): ${expr}"
          return 0
        fi
      fi
    fi
    sleep 3
  done

  echo "FAIL: /api/ds/query for [${title} (${ref_id})] '${expr}' did not return HTTP 200 with non-empty frames within 60s (last HTTP ${HTTP_CODE})" >&2
  if [[ -n "${HTTP_BODY}" ]]; then
    echo "${HTTP_BODY}" >&2
  fi
  return 1
}

run_test() {
  echo "=== o03-grafana-dashboard: $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="
  echo "Starting port-forward for svc/kube-prometheus-stack-grafana (127.0.0.1:${GRAFANA_LOCAL_PORT}:80)..."
  start_port_forward

  local base_url="http://127.0.0.1:${GRAFANA_LOCAL_PORT}"
  local raw=""

  echo ""
  echo "--- [1/4] Checking GET /api/health ---"
  raw="$(http_get "${base_url}/api/health" 0)"
  split_http_response "${raw}"
  if [[ "${HTTP_CODE}" != "200" ]]; then
    echo "FAIL: GET /api/health returned HTTP ${HTTP_CODE}" >&2
    echo "${HTTP_BODY}" >&2
    return 1
  fi
  echo "${HTTP_BODY}"
  if ! jq -e '.database == "ok"' <<<"${HTTP_BODY}" >/dev/null; then
    echo "FAIL: expected database == ok" >&2
    return 1
  fi

  echo ""
  echo "--- [2/4] Checking GET /api/datasources ---"
  raw="$(http_get "${base_url}/api/datasources" 1)"
  split_http_response "${raw}"
  if [[ "${HTTP_CODE}" != "200" ]]; then
    echo "FAIL: GET /api/datasources returned HTTP ${HTTP_CODE}" >&2
    echo "${HTTP_BODY}" >&2
    return 1
  fi
  local ds_uid
  ds_uid="$(jq -r '
    ([.[] | select(.type == "prometheus" and .uid == "prometheus")][0].uid)
    // ([.[] | select(.type == "prometheus")][0].uid)
    // ""
  ' <<<"${HTTP_BODY}")"
  if [[ -z "${ds_uid}" ]]; then
    echo "FAIL: no prometheus datasource found" >&2
    return 1
  fi
  echo "Found Prometheus datasource uid=${ds_uid}"

  echo ""
  echo "--- [3/4] Checking GET /api/dashboards/uid/${DASHBOARD_UID} ---"
  raw="$(http_get "${base_url}/api/dashboards/uid/${DASHBOARD_UID}" 1)"
  split_http_response "${raw}"
  if [[ "${HTTP_CODE}" != "200" ]]; then
    echo "FAIL: GET /api/dashboards/uid/${DASHBOARD_UID} returned HTTP ${HTTP_CODE}" >&2
    echo "${HTTP_BODY}" >&2
    return 1
  fi

  local panel_count
  panel_count="$(jq '.dashboard.panels | length' <<<"${HTTP_BODY}")"
  if [[ "${panel_count}" -ne 12 ]]; then
    echo "FAIL: expected 12 panels in dashboard ${DASHBOARD_UID}, got ${panel_count}" >&2
    return 1
  fi
  echo "Dashboard uid=${DASHBOARD_UID} loaded with ${panel_count} panels:"
  jq -r '.dashboard.panels[] | "  [\(.id)] \(.title) (\(.type))"' <<<"${HTTP_BODY}"

  echo ""
  echo "--- [4/4] Querying every panel target via POST /api/ds/query (up to 60s each) ---"
  local targets_tsv
  targets_tsv="$(jq -r '
    .dashboard.panels[] as $p |
    $p.targets[] |
    [$p.title, .refId, .expr] | @tsv
  ' <<<"${HTTP_BODY}")"

  local title ref_id expr
  local queried=0
  while IFS=$'\t' read -r title ref_id expr; do
    [[ -n "${expr}" ]] || continue
    query_ds_panel_target "${base_url}" "${ds_uid}" "${title}" "${ref_id}" "${expr}"
    queried=$((queried + 1))
  done <<<"${targets_tsv}"

  if [[ "${queried}" -lt 7 ]]; then
    echo "FAIL: expected >=7 panel target queries, executed ${queried}" >&2
    return 1
  fi

  echo ""
  echo "PASS: o03-grafana-dashboard verified Grafana /api/health, datasource=${ds_uid}, dashboard=${DASHBOARD_UID} (12 panels), and ${queried} non-empty /api/ds/query panel queries"
}

run_test 2>&1 | tee "${OUT_FILE}"
