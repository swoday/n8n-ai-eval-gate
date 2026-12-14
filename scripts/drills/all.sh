#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

MODE="${MODE:-local}"
PHASE="${PHASE:-both}"
EVID_DATE="${EVID_DATE:-$(date +%F)}"

unset OUT_FILE || true

drills=(1 2 3 4 5)
repro_results=()
fix_results=()
exit_codes=()
overall_rc=0

for n in "${drills[@]}"; do
  evid_file="${REPO_ROOT}/evidence/${EVID_DATE}-d${n}-${MODE}-${PHASE}.txt"
  echo "============================================================"
  echo "Running Drill D${n} (MODE=${MODE}, PHASE=${PHASE})"
  echo "============================================================"

  set +e
  MODE="${MODE}" PHASE="${PHASE}" EVID_DATE="${EVID_DATE}" "${SCRIPT_DIR}/d${n}.sh"
  rc=$?
  set -e

  exit_codes+=("${rc}")
  if [[ "${rc}" -ne 0 ]]; then
    overall_rc=1
  fi

  case "${PHASE}" in
    reproduce)
      repro_results+=("$([[ "${rc}" -eq 0 ]] && echo "PASS" || echo "FAIL")")
      fix_results+=("SKIP")
      ;;
    fix)
      repro_results+=("SKIP")
      fix_results+=("$([[ "${rc}" -eq 0 ]] && echo "PASS" || echo "FAIL")")
      ;;
    both)
      if [[ -f "${evid_file}" ]] && grep -Fq "PASS: D${n} ${MODE} reproduce" "${evid_file}"; then
        repro_results+=("PASS")
      else
        repro_results+=("FAIL")
      fi
      if [[ -f "${evid_file}" ]] && grep -Fq "PASS: D${n} ${MODE} fix" "${evid_file}"; then
        fix_results+=("PASS")
      else
        fix_results+=("FAIL")
      fi
      ;;
    *)
      repro_results+=("FAIL")
      fix_results+=("FAIL")
      ;;
  esac
done

echo ""
echo "=== Drill Regression Summary (MODE=${MODE}, PHASE=${PHASE}) ==="
printf "%-5s | %-9s | %-4s | %-4s\n" "Drill" "Reproduce" "Fix" "Exit"
printf "%s\n" "------+-----------+------+-----"
for idx in "${!drills[@]}"; do
  printf "D%-4s | %-9s | %-4s | %-4s\n" \
    "${drills[$idx]}" \
    "${repro_results[$idx]}" \
    "${fix_results[$idx]}" \
    "${exit_codes[$idx]}"
done

exit "${overall_rc}"
