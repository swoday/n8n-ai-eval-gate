#!/usr/bin/env bash
# Shared library for chaos/regression drills (d1..d5) in local and k3d modes.

SCRIPT_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_LIB_DIR}/../.." && pwd)"

MODE="${MODE:-local}"
PHASE="${PHASE:-both}"
EVID_DATE="${EVID_DATE:-$(date +%F)}"
USE_TSX="${USE_TSX:-0}"
PROM_SVC="${PROM_SVC:-kp-stack-prometheus}"
MONITORING_NAMESPACE="${MONITORING_NAMESPACE:-monitoring}"
EVAL_NAMESPACE="${EVAL_NAMESPACE:-eval-gate}"

if [[ "${USE_TSX}" == "1" ]]; then
  CLI=("${REPO_ROOT}/node_modules/.bin/tsx" "${REPO_ROOT}/src/cli.ts")
else
  CLI=(node "${REPO_ROOT}/dist/cli.js")
fi

DRILL_NUM=""
DRILL_TITLE=""
WORK_DIR=""
DRILL_PIDS_FILE=""
K3D_ENV_MODIFIED=0
K3D_ENV_MARKER=""
OUT_FILE="${OUT_FILE:-}"

drill_init() {
  DRILL_NUM="$1"
  DRILL_TITLE="$2"

  case "${MODE}" in
    local | k3d) ;;
    *)
      echo "ERROR: Invalid MODE='${MODE}' (expected local|k3d)" >&2
      return 2
      ;;
  esac

  case "${PHASE}" in
    reproduce | fix | both) ;;
    *)
      echo "ERROR: Invalid PHASE='${PHASE}' (expected reproduce|fix|both)" >&2
      return 2
      ;;
  esac

  cd "${REPO_ROOT}" || return 2

  if [[ -z "${OUT_FILE}" ]]; then
    OUT_FILE="${REPO_ROOT}/evidence/${EVID_DATE}-d${DRILL_NUM}-${MODE}-${PHASE}.txt"
  fi
  mkdir -p "$(dirname "${OUT_FILE}")"

  WORK_DIR="$(mktemp -d "${REPO_ROOT}/tmp-drill-d${DRILL_NUM}.XXXXXX")"
  DRILL_PIDS_FILE="${WORK_DIR}/pids"
  : >"${DRILL_PIDS_FILE}"
  K3D_ENV_MARKER="${WORK_DIR}/k3d_env_modified"

  trap drill_cleanup EXIT INT TERM
}

record_pid() {
  local pid="$1"
  if [[ -n "${pid}" && -n "${DRILL_PIDS_FILE}" ]]; then
    echo "${pid}" >>"${DRILL_PIDS_FILE}"
  fi
}

stop_pid() {
  local pid="${1:-}"
  if [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null; then
    kill "${pid}" 2>/dev/null || true
    wait "${pid}" 2>/dev/null || true
  fi
}

# shellcheck disable=SC2329
drill_cleanup() {
  set +e
  if [[ -n "${DRILL_PIDS_FILE}" && -f "${DRILL_PIDS_FILE}" ]]; then
    while IFS= read -r pid; do
      stop_pid "${pid}"
    done <"${DRILL_PIDS_FILE}"
  fi
  if [[ "${MODE}" == "k3d" ]] && { [[ "${K3D_ENV_MODIFIED}" == "1" ]] || [[ -f "${K3D_ENV_MARKER}" ]]; }; then
    echo "--- Cleanup: resetting deployment/eval-gate env to safe defaults ---" >&2
    k3d_reset_env || true
  fi
  if [[ -n "${WORK_DIR}" && -d "${WORK_DIR}" ]]; then
    rm -rf "${WORK_DIR}"
  fi
}

alloc_port() {
  node -e '
    const net = require("node:net");
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      process.stdout.write(String(srv.address().port));
      srv.close();
    });
  '
}

wait_http_ok() {
  local url="$1"
  local attempts="${2:-50}"
  local sleep_s="${3:-0.2}"
  local _
  for _ in $(seq 1 "${attempts}"); do
    if curl -sf "${url}" >/dev/null 2>&1; then
      return 0
    fi
    sleep "${sleep_s}"
  done
  echo "FAIL: timed out waiting for HTTP 200 on ${url}" >&2
  return 1
}

wait_pid_http_ok() {
  local pid="$1"
  local url="$2"
  local log_file="$3"
  local attempts="${4:-50}"
  local sleep_s="${5:-0.2}"
  local _
  for _ in $(seq 1 "${attempts}"); do
    if ! kill -0 "${pid}" 2>/dev/null; then
      echo "FAIL: process (pid=${pid}) exited prematurely before ${url} became ready" >&2
      cat "${log_file}" >&2 || true
      return 1
    fi
    if curl -sf "${url}" >/dev/null 2>&1; then
      return 0
    fi
    sleep "${sleep_s}"
  done
  echo "FAIL: timed out waiting for ${url} (pid=${pid})" >&2
  cat "${log_file}" >&2 || true
  return 1
}

start_local_otlp_collector() {
  local port="$1"
  local out_json_file="$2"
  local log_file="$3"

  mkdir -p "$(dirname "${out_json_file}")" "$(dirname "${log_file}")"
  printf '[]\n' >"${out_json_file}"

  node -e '
    const fs = require("node:fs");
    const http = require("node:http");
    const port = Number(process.argv[1]);
    const outFile = process.argv[2];
    const payloads = [];

    const writeAtomic = () => {
      const tmp = outFile + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(payloads, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, outFile);
    };
    writeAtomic();

    const server = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (req.method === "GET" && urlPath === "/healthz") {
        const body = JSON.stringify({ status: "ok", batches: payloads.length });
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      if (req.method === "POST" && urlPath === "/v1/traces") {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            payloads.push(parsed);
            writeAtomic();
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
          } catch (err) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: String(err) }));
          }
        });
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{\"error\":\"not_found\"}");
    });

    server.listen(port, "127.0.0.1", () => {
      process.stdout.write("otlp-collector listening on 127.0.0.1:" + port + "\n");
    });

    const shutdown = () => {
      server.closeAllConnections?.();
      server.close(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  ' "${port}" "${out_json_file}" </dev/null >"${log_file}" 2>&1 &
  local pid=$!
  record_pid "${pid}"

  wait_pid_http_ok "${pid}" "http://127.0.0.1:${port}/healthz" "${log_file}" 40 0.1
  echo "${pid}"
}

start_local_mock() {
  local port="$1"
  local scenario="$2"
  local drop_ctx="$3"
  local otlp_endpoint="$4"
  local log_file="$5"

  mkdir -p "$(dirname "${log_file}")"
  OTEL_EXPORTER_OTLP_ENDPOINT="${otlp_endpoint}" \
  MOCK_DROP_SUBWORKFLOW_CONTEXT="${drop_ctx}" \
    "${CLI[@]}" mock-provider --port "${port}" --scenario "${scenario}" \
    </dev/null >"${log_file}" 2>&1 &
  local pid=$!
  record_pid "${pid}"

  wait_pid_http_ok "${pid}" "http://127.0.0.1:${port}/healthz" "${log_file}" 50 0.2
  echo "${pid}"
}

start_local_serve() {
  local port="$1"
  local scenario="$2"
  local judge_mode="$3"
  local judge_protocol="$4"
  local retry_policy="$5"
  local max_cost="$6"
  local drop_ctx="$7"
  local otlp_endpoint="$8"
  local log_file="$9"

  mkdir -p "$(dirname "${log_file}")"
  local args=(
    serve
    --host 127.0.0.1
    --port "${port}"
    --interval-s 60
    --dataset "${REPO_ROOT}/datasets/golden.jsonl"
    --baseline "${REPO_ROOT}/baseline/baseline.json"
    --contract "${REPO_ROOT}/judge/contract.json"
    --scenario "${scenario}"
    --judge-mode "${judge_mode}"
    --judge-protocol "${judge_protocol}"
    --retry-policy "${retry_policy}"
  )
  if [[ -n "${max_cost}" ]]; then
    args+=(--max-run-cost-usd "${max_cost}")
  fi

  OTEL_EXPORTER_OTLP_ENDPOINT="${otlp_endpoint}" \
  MOCK_DROP_SUBWORKFLOW_CONTEXT="${drop_ctx}" \
    "${CLI[@]}" "${args[@]}" \
    </dev/null >"${log_file}" 2>&1 &
  local pid=$!
  record_pid "${pid}"

  wait_pid_http_ok "${pid}" "http://127.0.0.1:${port}/healthz" "${log_file}" 150 0.2
  echo "${pid}"
}

k3d_wait_rollout() {
  kubectl -n "${EVAL_NAMESPACE}" rollout status deployment/eval-gate --timeout=180s
}

k3d_set_env() {
  K3D_ENV_MODIFIED=1
  if [[ -n "${K3D_ENV_MARKER}" ]]; then
    : >"${K3D_ENV_MARKER}"
  fi
  kubectl -n "${EVAL_NAMESPACE}" set env deployment/eval-gate "$@"
}

k3d_mark_clean() {
  K3D_ENV_MODIFIED=0
  if [[ -n "${K3D_ENV_MARKER}" && -f "${K3D_ENV_MARKER}" ]]; then
    rm -f "${K3D_ENV_MARKER}"
  fi
}

k3d_reset_env() {
  kubectl -n "${EVAL_NAMESPACE}" set env deployment/eval-gate \
    EVAL_SCENARIO=baseline \
    EVAL_JUDGE_MODE=fair \
    EVAL_JUDGE_PROTOCOL=swap \
    EVAL_RETRY_POLICY=safe \
    EVAL_MAX_RUN_COST_USD- \
    MOCK_DROP_SUBWORKFLOW_CONTEXT-
  k3d_wait_rollout
  k3d_mark_clean
}

k3d_resolve_prom_svc() {
  local svc="${PROM_SVC}"
  if ! kubectl -n "${MONITORING_NAMESPACE}" get svc "${svc}" >/dev/null 2>&1; then
    if [[ "${svc}" == "kp-stack-prometheus" ]] && \
       kubectl -n "${MONITORING_NAMESPACE}" get svc kube-prometheus-stack-prometheus >/dev/null 2>&1; then
      svc="kube-prometheus-stack-prometheus"
    fi
  fi
  echo "${svc}"
}

k3d_start_prom_pf() {
  local local_port="$1"
  local svc
  svc="$(k3d_resolve_prom_svc)"
  local pf_log="${WORK_DIR}/prom-pf.log"

  kubectl port-forward --address 127.0.0.1 -n "${MONITORING_NAMESPACE}" \
    "svc/${svc}" "${local_port}:9090" </dev/null >"${pf_log}" 2>&1 &
  local pid=$!
  record_pid "${pid}"

  wait_pid_http_ok "${pid}" "http://127.0.0.1:${local_port}/-/ready" "${pf_log}" 30 1
  echo "${pid}"
}

k3d_start_jaeger_pf() {
  local local_port="$1"
  local pf_log="${WORK_DIR}/jaeger-pf.log"

  kubectl port-forward --address 127.0.0.1 -n "${EVAL_NAMESPACE}" \
    svc/jaeger "${local_port}:16686" </dev/null >"${pf_log}" 2>&1 &
  local pid=$!
  record_pid "${pid}"

  wait_pid_http_ok "${pid}" "http://127.0.0.1:${local_port}/api/services" "${pf_log}" 30 1
  echo "${pid}"
}

prom_query() {
  local prom_url="$1"
  local promql="$2"
  curl -sf -G --data-urlencode "query=${promql}" "${prom_url}/api/v1/query"
}

prom_alerts() {
  local prom_url="$1"
  curl -sf "${prom_url}/api/v1/alerts"
}

jaeger_traces() {
  local jaeger_url="$1"
  local service="$2"
  local limit="${3:-10}"
  local start_us="${4:-}"
  local args=(
    -sf -G
    --data-urlencode "service=${service}"
    --data-urlencode "limit=${limit}"
  )
  if [[ -n "${start_us}" ]]; then
    args+=(--data-urlencode "start=${start_us}")
  fi
  curl "${args[@]}" "${jaeger_url}/api/traces"
}

k3d_pod_logs() {
  local tail="${1:-200}"
  kubectl -n "${EVAL_NAMESPACE}" logs deployment/eval-gate --tail="${tail}"
}

assert_file_contains() {
  local file="$1"
  local pattern="$2"
  local desc="$3"
  if ! grep -Fq "${pattern}" "${file}"; then
    echo "FAIL: ${desc} (expected '${pattern}' in ${file})" >&2
    return 1
  fi
}

assert_jq() {
  local file_or_json="$1"
  local expr="$2"
  local desc="$3"
  if [[ -f "${file_or_json}" ]]; then
    if ! jq -e "${expr}" "${file_or_json}" >/dev/null; then
      echo "FAIL: ${desc} (jq '${expr}' failed on ${file_or_json})" >&2
      jq '.' "${file_or_json}" >&2 || true
      return 1
    fi
  else
    if ! jq -e "${expr}" <<<"${file_or_json}" >/dev/null; then
      echo "FAIL: ${desc} (jq '${expr}' failed)" >&2
      printf '%s\n' "${file_or_json}" >&2
      return 1
    fi
  fi
}

# Wait until a Prometheus query satisfies a jq predicate (handles scrape interval lag in k3d)
wait_prom_jq() {
  local prom_url="$1"
  local promql="$2"
  local jq_expr="$3"
  local attempts="${4:-20}"
  local sleep_s="${5:-3}"
  local _ resp=""
  for _ in $(seq 1 "${attempts}"); do
    if resp="$(prom_query "${prom_url}" "${promql}" 2>/dev/null)"; then
      if jq -e "${jq_expr}" <<<"${resp}" >/dev/null 2>&1; then
        printf '%s\n' "${resp}"
        return 0
      fi
    fi
    sleep "${sleep_s}"
  done
  echo "FAIL: Prometheus query '${promql}' did not satisfy '${jq_expr}' after ${attempts} attempts" >&2
  if [[ -n "${resp}" ]]; then
    jq '.' <<<"${resp}" >&2 || printf '%s\n' "${resp}" >&2
  fi
  return 1
}

run_drill_main() {
  local fn_name="$1"
  {
    echo "=== D${DRILL_NUM} (${DRILL_TITLE}) | mode=${MODE} phase=${PHASE} | $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="
    "${fn_name}"
  } 2>&1 | tee "${OUT_FILE}"
}
