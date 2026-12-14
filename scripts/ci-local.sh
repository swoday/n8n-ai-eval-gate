#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

SCENARIO="${SCENARIO:-baseline}"
JUDGE_MODE="${JUDGE_MODE:-fair}"
BASELINE="${BASELINE:-baseline/baseline.json}"
SKIP_CHECKS="${SKIP_CHECKS:-0}"
USE_TSX="${USE_TSX:-0}"

if [[ "${SKIP_CHECKS}" == "0" ]]; then
  npm run typecheck
  npm run lint
  npm test
  npm run build
fi

if [[ "${USE_TSX}" == "1" ]]; then
  CLI=(./node_modules/.bin/tsx src/cli.ts)
else
  CLI=(node dist/cli.js)
fi

WORK_DIR="$(mktemp -d "${REPO_ROOT}/tmp-ci-local.XXXXXX")"
MOCK_PID=""

# shellcheck disable=SC2329
cleanup() {
  if [[ -n "${MOCK_PID}" ]] && kill -0 "${MOCK_PID}" 2>/dev/null; then
    kill "${MOCK_PID}" 2>/dev/null || true
    wait "${MOCK_PID}" 2>/dev/null || true
  fi
  rm -rf "${WORK_DIR}"
}
trap cleanup EXIT INT TERM

PORT="$(node -e '
  const net = require("node:net");
  const srv = net.createServer();
  srv.listen(0, "127.0.0.1", () => {
    process.stdout.write(String(srv.address().port));
    srv.close();
  });
')"

"${CLI[@]}" mock-provider --port "${PORT}" --scenario "${SCENARIO}" \
  >"${WORK_DIR}/mock-provider.log" 2>&1 &
MOCK_PID=$!

ready=0
for _ in $(seq 1 50); do
  if ! kill -0 "${MOCK_PID}" 2>/dev/null; then
    echo "FAIL: mock-provider exited prematurely" >&2
    cat "${WORK_DIR}/mock-provider.log" >&2 || true
    exit 2
  fi
  if curl -sf "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.2
done

if [[ "${ready}" -ne 1 ]]; then
  echo "FAIL: timed out waiting for mock-provider on 127.0.0.1:${PORT}/healthz" >&2
  cat "${WORK_DIR}/mock-provider.log" >&2 || true
  exit 2
fi

"${CLI[@]}" run \
  --cases datasets/golden.jsonl \
  --endpoint "http://127.0.0.1:${PORT}/v1/respond" \
  --out "${WORK_DIR}/run"

"${CLI[@]}" grade \
  --cases datasets/golden.jsonl \
  --outputs "${WORK_DIR}/run/outputs.jsonl" \
  --out "${WORK_DIR}/report.json" \
  --min-pass-rate 0

"${CLI[@]}" judge \
  --cases datasets/golden.jsonl \
  --outputs "${WORK_DIR}/run/outputs.jsonl" \
  --mode "${JUDGE_MODE}" \
  --contract judge/contract.json \
  --out "${WORK_DIR}/judge"

set +e
"${CLI[@]}" gate check \
  --baseline "${BASELINE}" \
  --report "${WORK_DIR}/report.json" \
  --run "${WORK_DIR}/run/run.json" \
  --judge "${WORK_DIR}/judge/judge-report.json" \
  --cases datasets/golden.jsonl \
  --out "${WORK_DIR}/gate.json"
rc=$?
set -e

exit "${rc}"
