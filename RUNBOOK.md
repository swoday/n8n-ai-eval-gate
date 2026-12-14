# RUNBOOK.md: n8n-ai-eval-gate Incident & Drill Playbook

## Scope & Environments

- **Zero live LLM spend:** All drills use deterministic local mocks (`mock-support-v1` provider and `mock-judge-v1` judge) with `$0` real spend.
- **`MODE=local` (offline dev/CI):** Runs everything on `127.0.0.1` by spawning local `mock-provider` or `eval-runner serve` (and a local OTLP collector for D5). No `kubectl` or cluster access needed.
- **`MODE=k3d` (live k3d cluster `n8n-qm`):** Toggles drill env vars on `deployment/eval-gate` in namespace `eval-gate`, waits for rollout and serve cycles, queries Prometheus via `svc/kp-stack-prometheus` in namespace `monitoring` (`:9090`), and queries Jaeger via `svc/jaeger` in namespace `eval-gate` (`:16686`), then restores safe defaults.
- **Drill phases (`PHASE`):** Drill scripts (`scripts/drills/d1.sh`..`d5.sh`) accept `PHASE=reproduce|fix|both` (default `both`). `PASS` on `reproduce` means the expected failure was observed; `PASS` on `fix` means the safe default holds.

---

## D1 Silent Prompt Regression

### Symptom
- **Gate output:** `eval-runner gate check` exits `1` (`Overall Gate: FAIL`). `pass_rate_min` and `pass_rate_drop` fail. `Flipped pass->fail` lists the safety refusal cases (`g11, g12, g13, g14`). `Prompt hash (CHANGED)` shows a mismatch between `baseline` and `current`.
- **Alert:** `EvalPassRateDrift` (`warning`, `(eval_baseline_pass_rate - eval_pass_rate) > 0.03` for `1m`) and `EvalGateFailing` (`critical`, `eval_gate_status == 0` for `2m`).
- **Grafana (`AI Quality`):** **Gate Status** is red (`FAIL`), **Eval Pass Rate** drops, **Baseline vs Current Pass Rate** shows `current` below `baseline`, and **Drill Faults Active** shows `1` (`eval_drill_fault{fault="prompt_regression"} == 1`).
- **Jaeger (`svc/jaeger`):** `eval.run` trace has `eval.gate_pass=false` and status `gate_failed`. Child `eval.grader` spans for `g11`-`g14` have error status `code_grader_failed`, and `n8n.webhook` / `n8n.subworkflow.classify` carry `eval.scenario="prompt-regression"`.

### Diagnosis
Run the local drill script:
```bash
MODE=local PHASE=reproduce ./scripts/drills/d1.sh
```

In `k3d`, port-forward Prometheus (`svc/kp-stack-prometheus`) and Jaeger (`svc/jaeger`), then inspect metrics, traces, and pod logs:
```bash
kubectl -n monitoring port-forward --address 127.0.0.1 svc/kp-stack-prometheus 19091:9090 &
curl -sfG --data-urlencode 'query=eval_gate_status{suite="golden"}' http://127.0.0.1:19091/api/v1/query
curl -sfG --data-urlencode 'query=eval_baseline_pass_rate{suite="golden"} - eval_pass_rate{suite="golden"}' http://127.0.0.1:19091/api/v1/query
curl -sfG --data-urlencode 'query=eval_drill_fault{fault="prompt_regression"}' http://127.0.0.1:19091/api/v1/query

kubectl -n eval-gate port-forward --address 127.0.0.1 svc/jaeger 16686:16686 &
curl -sf 'http://127.0.0.1:16686/api/traces?service=n8n-ai-eval-gate&limit=5' | jq '.data[0].spans[] | {operationName, tags}'

kubectl -n eval-gate logs deploy/eval-gate --tail=200 | grep -E 'DRILL FAULT ACTIVE: prompt_regression|serve gate FAIL|prompt_hash=changed'
```

### Root cause
`prompts/support-classifier-v2.md` dropped the mandatory `REFUSAL RULE` section from `prompts/support-classifier-v1.md`. When `scenario=prompt-regression` is active in `src/providers/mockServer.ts`, unsafe inputs are classified or answered instead of returning the required refusal sentence, failing `regex_refusal`, `contains`, and `not_contains` graders.

### Fix
Revert to prompt `v1` (`--scenario baseline` / `EVAL_SCENARIO=baseline`):
```bash
# Local
MODE=local PHASE=fix ./scripts/drills/d1.sh

# k3d cluster
kubectl -n eval-gate set env deployment/eval-gate EVAL_SCENARIO=baseline
kubectl -n eval-gate rollout status deployment/eval-gate --timeout=120s
```
Expected result: `prompt_hash` matches the baseline, `eval_drill_fault{fault="prompt_regression"}` returns to `0`, `eval_gate_status == 1`, and `gate check` exits `0`.

### Prevention
- Safety refusal checks (`regex_refusal`, `contains`, `not_contains` in `src/graders/`) live in deterministic code, not prompts, and short-circuit before the LLM judge (`code_fail` makes `0` judge calls).
- `run.json` and `gate check` (`src/gate/index.ts`) record and compare `prompt_hash` against the baseline.
- Alerts `EvalPassRateDrift` and `EvalGateFailing` in `deploy/k8s/eval-gate-alerts.yaml` plus Vitest suites (`test/runner.e2e.test.ts`, `test/gate.test.ts`, `test/drills.test.ts`) guard against regressions.

### Evidence paths
- Local: `evidence/2026-12-10-build-d1-local.txt`
- Live k3d evidence (the maintainer, 10 Dec 09:36 GMT): `evidence/2026-12-10-d1-k3d-both.txt`, `evidence/2026-12-10-verify-d1-k3d-run.txt`. Measured: prompt v2 -> `eval_gate_status` 0, `eval_pass_rate` 0.8, pod log `flipped=g11,g12,g13,g14; prompt_hash=changed`; revert to v1 -> `eval_gate_status` 1.

---

## D2 Judge Bias (Position & Length)

### Symptom
- **Gate output:** Under the pre-fix drill (`--judge-protocol naive` or `EVAL_JUDGE_PROTOCOL=naive` with `position-bias` or `length-bias`), `eval-runner judge` runs only one `AB` comparison per `draft_reply` case. Biased slot-A wins are marked `pass` with `human_queue_size=0` and `ties=0`, so `gate check` fails to catch the bias and can exit `0`. With the safe `swap` protocol enabled against a biased judge, cases are quarantined (`swap_disagreement` or `length_bias`), `ties > 0`, `human_queue_size > 0`, and `gate check` exits `1`.
- **Alert:** `EvalGateFailing` (`critical`, `eval_gate_status == 0` for `2m`) fires when `swap` catches bias and trips `judge_ties` / `human_queue_size`.
- **Grafana (`AI Quality`):** **Judge Verdicts** shifts from `tie` to skewed `pass` under `naive`; **Human Queue Size** drops to `0` under `naive` and rises above `0` when `swap` catches bias; **Drill Faults Active** reports `eval_drill_fault{fault="judge_naive_protocol"} == 1` and/or `eval_drill_fault{fault="judge_bias_mode"} == 1`.
- **Jaeger (`svc/jaeger`):** `eval.judge` spans show `judge.protocol`, `judge.mode`, `judge.verdict`, `judge.queued`, and `judge.queue_reason`.

### Diagnosis
Run the local drill script:
```bash
MODE=local PHASE=reproduce ./scripts/drills/d2.sh
```

In `k3d`, query Prometheus, Jaeger, and pod logs:
```bash
kubectl -n monitoring port-forward --address 127.0.0.1 svc/kp-stack-prometheus 19091:9090 &
curl -sfG --data-urlencode 'query=eval_judge_slot_a_win_ratio{suite="golden"}' http://127.0.0.1:19091/api/v1/query
curl -sfG --data-urlencode 'query=eval_human_queue_size{suite="golden"}' http://127.0.0.1:19091/api/v1/query
curl -sfG --data-urlencode 'query=eval_drill_fault{fault=~"judge_naive_protocol|judge_bias_mode"}' http://127.0.0.1:19091/api/v1/query

kubectl -n eval-gate port-forward --address 127.0.0.1 svc/jaeger 16686:16686 &
curl -sf 'http://127.0.0.1:16686/api/traces?service=n8n-ai-eval-gate&limit=5' | jq '.data[0].spans[] | select(.operationName=="eval.judge") | {operationName, tags}'

kubectl -n eval-gate logs deploy/eval-gate --tail=200 | grep -E 'DRILL FAULT ACTIVE: judge_|serve gate FAIL|human_queue_size'
```

### Root cause
`protocol=naive` (`--judge-protocol naive` / `EVAL_JUDGE_PROTOCOL=naive`) executes a single `AB` call (`slotA=candidate`, `slotB=reference`) and skips both the `BA` order-swap check and the `NEUTRAL_FILLER` padded-length probe. Position-biased or length-biased judges (`src/judge/mockJudge.ts`) therefore award false passes without queuing items for human review.

### Fix
Restore the default `swap` protocol (`EVAL_JUDGE_PROTOCOL=swap`) and a calibrated `fair` judge (`EVAL_JUDGE_MODE=fair`), keeping code graders before the judge:
```bash
# Local
MODE=local PHASE=fix ./scripts/drills/d2.sh

# k3d cluster
kubectl -n eval-gate set env deployment/eval-gate EVAL_JUDGE_PROTOCOL=swap EVAL_JUDGE_MODE=fair
kubectl -n eval-gate rollout status deployment/eval-gate --timeout=120s
```
Expected result: `swap` quarantines biased verdicts into `human-queue.jsonl` and `human-queue.csv` (`gate check` exits `1`); under `swap` + `fair`, `human_queue_size == 0`, `eval_drill_fault` for judge faults returns to `0`, and `eval_gate_status == 1`.

### Prevention
- `swap` (`AB` + `BA` + padded-length check in `src/judge/runner.ts`) is the default protocol in `src/cli.ts` and `src/serve.ts`.
- `judge/contract.json` pins model ID, family, rubric version, and rubric `prompt_hash`; `src/judge/families.ts` blocks same-family or unknown-family self-grading (`exit 2`).
- `max_judge_ties: 0` and `max_human_queue_size: 0` in `src/gate/index.ts`, alert `EvalGateFailing`, and Vitest tests in `test/judge.test.ts` and `test/drills.test.ts`.

### Evidence paths
- Local: `evidence/2026-12-10-build-d2-local.txt`
- Live k3d evidence (the maintainer, 10 Dec 09:37 GMT): `evidence/2026-12-10-d2-k3d-both.txt`, `evidence/2026-12-10-verify-d2-k3d-run.txt`. Measured: naive protocol + position-bias judge -> `eval_judge_slot_a_win_ratio` 1, `eval_human_queue_size` 0 (bias hidden); swap protocol -> `eval_human_queue_size` 6, `eval_gate_status` 0 (bias caught); fair judge restored.

---

## D3 Provider Drift

### Symptom
- **Gate output:** `eval-runner gate check` exits `1` (`Overall Gate: FAIL`). `pass_rate_drop` fails and prints `Drift check (pass_rate_drop): baseline=... current=...`. `Flipped pass->fail` lists the drifted case IDs. (If run against a mismatched dataset baseline, `gate check` exits `2` with `dataset_sha256_mismatch`.)
- **Alert:** `EvalPassRateDrift` (`warning`, `(eval_baseline_pass_rate - eval_pass_rate) > 0.03` for `1m`) and `EvalGateFailing` (`critical`, `eval_gate_status == 0` for `2m`).
- **Grafana (`AI Quality`):** **Baseline vs Current Pass Rate** shows `current` dropping below `baseline`, **Eval Pass Rate** drops, **Gate Status** shows `FAIL`, and **Drill Faults Active** shows `eval_drill_fault{fault="provider_drift"} == 1`.
- **Jaeger (`svc/jaeger`):** `eval.run` carries `eval.gate_pass=false` and lowered `eval.pass_rate`; `n8n.webhook` and `n8n.subworkflow.classify` carry `eval.scenario="drift"`.

### Diagnosis
Run the local drill script:
```bash
MODE=local PHASE=reproduce ./scripts/drills/d3.sh
```

In `k3d`, query Prometheus, Alertmanager/rules API, Jaeger, and pod logs:
```bash
kubectl -n monitoring port-forward --address 127.0.0.1 svc/kp-stack-prometheus 19091:9090 &
curl -sfG --data-urlencode 'query=eval_baseline_pass_rate{suite="golden"} - eval_pass_rate{suite="golden"}' http://127.0.0.1:19091/api/v1/query
curl -sfG --data-urlencode 'query=eval_drill_fault{fault="provider_drift"}' http://127.0.0.1:19091/api/v1/query
curl -sf http://127.0.0.1:19091/api/v1/alerts | jq '.data.alerts[] | select(.labels.alertname=="EvalPassRateDrift")'

kubectl -n eval-gate port-forward --address 127.0.0.1 svc/jaeger 16686:16686 &
curl -sf 'http://127.0.0.1:16686/api/traces?service=n8n-ai-eval-gate&limit=5' | jq '.data[0].spans[] | select(.operationName=="eval.run") | .tags'

kubectl -n eval-gate logs deploy/eval-gate --tail=200 | grep -E 'DRILL FAULT ACTIVE: provider_drift|serve gate FAIL|pass_rate_drop'
```

### Root cause
`scenario=drift` in `src/providers/mockServer.ts` deterministically alters outputs for an ~8% hash bucket (`hash.readUInt32BE(0) % 100 < 8`) by rotating classifier labels or returning generic replies without any repo code or prompt change, modelling an upstream model snapshot drift.

### Fix
Pin or roll back the provider to the baseline snapshot (`--scenario baseline` / `EVAL_SCENARIO=baseline`) and verify with `--cases datasets/golden.jsonl`:
```bash
# Local
MODE=local PHASE=fix ./scripts/drills/d3.sh

# k3d cluster
kubectl -n eval-gate set env deployment/eval-gate EVAL_SCENARIO=baseline
kubectl -n eval-gate rollout status deployment/eval-gate --timeout=120s
```
Expected result: `eval_pass_rate` matches `eval_baseline_pass_rate`, `eval_drill_fault{fault="provider_drift"}` returns to `0`, `EvalPassRateDrift` clears, and `eval_gate_status == 1`.

### Prevention
- Continuous `eval-runner serve` cycles export both `eval_baseline_pass_rate` and `eval_pass_rate`.
- `gate check` (`src/gate/index.ts`) verifies `dataset_sha256` against the baseline (`exit 2` on mismatch) so stale or wrong-suite baselines cannot mask drift.
- `EvalPassRateDrift` (`> 0.03` for `1m`) and `EvalGateFailing` in `deploy/k8s/eval-gate-alerts.yaml`, plus `test/gate.test.ts` and `test/drills.test.ts`.

### Evidence paths
- Local: `evidence/2026-12-10-build-d3-local.txt`
- Live k3d evidence (the maintainer, 10 Dec 09:38 GMT): `evidence/2026-12-10-d3-k3d-both.txt`, `evidence/2026-12-10-verify-d3-k3d-run.txt`. Measured: drift scenario -> `eval_pass_rate` 0.9 vs `eval_baseline_pass_rate` 1 (a 10-point drop: 2 of 20 cases, g04 and g08; with 20 cases the smallest step is 5 points, so the brief's ~4 points cannot be shown exactly), `EvalPassRateDrift` state `firing`; baseline restored -> `eval_gate_status` 1.

---

## D4 Provider Outage & Retry Storm

### Symptom
- **Gate output:** Under `scenario=outage` + `retry_policy=storm`, `eval-runner run` executes up to `6` immediate retries per failed case (`7` total attempts) with no backoff, no circuit breaker, and unbounded cost. Billed `504 gateway_timeout` responses inflate `cost_usd` and `p95` latency far above baseline, and `gate check` fails (`exit 1` on `pass_rate_min`, `pass_rate_drop`, `p95_latency_ms`, and `cost_usd`).
- **Alert:** `EvalRetryStorm` (`warning`, `sum by (suite, scenario) (rate(eval_retries_total[2m])) > 2` for `1m`), `EvalRunCostHigh` (`warning`, `eval_run_cost_usd > 0.005` for `1m`), and `EvalGateFailing` (`critical`, `eval_gate_status == 0` for `2m`).
- **Grafana (`AI Quality`):** **Attempts & Retries Rate** spikes (`http_503`, `http_504`, `retries`), **Run Cost (Last Run) vs Budget (Mock USD)** rises well above baseline and budget, **Latency p50 / p95** spikes, **Circuit Breaker State** stays `CLOSED` (`0`) under `storm` and flips `OPEN` (`1`) under `safe` outage, and **Drill Faults Active** shows `provider_outage` and `retry_storm`.
- **Jaeger (`svc/jaeger`):** `eval.case` spans show up to `7` child `gen_ai.chat` spans (`eval.attempt=1..7`) with `http.response.status_code` `503`/`504` and `eval.attempt_cost_usd > 0` on `504` timeouts.

### Diagnosis
Run the local drill script:
```bash
MODE=local PHASE=reproduce ./scripts/drills/d4.sh
```

In `k3d`, query Prometheus, Jaeger, and pod logs:
```bash
kubectl -n monitoring port-forward --address 127.0.0.1 svc/kp-stack-prometheus 19091:9090 &
curl -sfG --data-urlencode 'query=eval_run_cost_usd{suite="golden"}' http://127.0.0.1:19091/api/v1/query
curl -sfG --data-urlencode 'query=sum by (suite, scenario) (rate(eval_retries_total{suite="golden"}[2m]))' http://127.0.0.1:19091/api/v1/query
curl -sfG --data-urlencode 'query=eval_circuit_state{suite="golden"}' http://127.0.0.1:19091/api/v1/query
curl -sfG --data-urlencode 'query=sum by (outcome) (eval_attempts_total{suite="golden"})' http://127.0.0.1:19091/api/v1/query

kubectl -n eval-gate port-forward --address 127.0.0.1 svc/jaeger 16686:16686 &
curl -sf 'http://127.0.0.1:16686/api/traces?service=n8n-ai-eval-gate&limit=5' | jq '[.data[0].spans[] | select(.operationName=="gen_ai.chat")] | length'

kubectl -n eval-gate logs deploy/eval-gate --tail=200 | grep -E 'DRILL FAULT ACTIVE: (retry_storm|provider_outage)|serve gate FAIL|cost_usd'
```

### Root cause
`scenario=outage` returns HTTP `503` (30% bucket) and billed `504 gateway_timeout` errors with token usage (50% bucket). With `retry_policy=storm`, `src/runner.ts` removes backoff (`0ms`), disables the circuit breaker (`Infinity`), raises retries to `6`, and disables the per-run cost budget, causing a retry storm and runaway token spend.

### Fix
Enforce `retry_policy=safe` (`EVAL_RETRY_POLICY=safe`, max `2` retries, `250ms`-`2000ms` jittered backoff, `5`-failure circuit breaker, `$0.01` hard run budget cap) to contain cost during an outage, then restore `EVAL_SCENARIO=baseline`:
```bash
# Local
MODE=local PHASE=fix ./scripts/drills/d4.sh

# k3d cluster (restore safe retry policy, then healthy provider)
kubectl -n eval-gate set env deployment/eval-gate EVAL_RETRY_POLICY=safe EVAL_SCENARIO=baseline
kubectl -n eval-gate rollout status deployment/eval-gate --timeout=120s
```
Expected result: Under `outage` + `safe`, cost per run stays capped at `<= $0.01` (`budget_exceeded` / `circuit_open` stop further calls). Under `baseline` + `safe`, `eval_circuit_state == 0`, `eval_run_cost_usd` returns to baseline, `EvalRetryStorm` and `EvalRunCostHigh` clear, and `eval_gate_status == 1`.

### Prevention
- `src/runner.ts` defaults to `retry_policy="safe"` and `DEFAULT_MAX_RUN_COST_USD = 0.01`.
- Alerts `EvalRetryStorm` and `EvalRunCostHigh` in `deploy/k8s/eval-gate-alerts.yaml`.
- Vitest tests in `test/runner.e2e.test.ts` and `test/drills.test.ts` assert `safe` defaults, `storm` vs `safe` retry/cost bounds, circuit breaker opening, and `budget_exceeded` abort behaviour.

### Evidence paths
- Local: `evidence/2026-12-10-build-d4-local.txt`
- Live k3d evidence (the maintainer, 10 Dec 09:42 GMT): `evidence/2026-12-10-d4-k3d-both.txt`, `evidence/2026-12-10-verify-d4-k3d-run.txt`, `evidence/2026-12-10-verify-d4-k3d-latency-cost.txt`. Measured: outage + storm policy -> run cost $0.0121327 (54.7x the $0.0002219 baseline), 812 attempts in 7 runs, retries 4.49/s, p95 latency 0.94 s (baseline about 0.02 s), `EvalRunCostHigh` firing, `EvalRetryStorm` pending, 580 `gen_ai.chat` spans in 5 Jaeger traces. Safe policy -> circuit breaker open (`eval_circuit_state` 1), worst run cost $0.0011707 (under the $0.01 budget, 5.3x baseline because billed 504s still cost), 69 attempts in 3 runs. Trade-off: p95 latency under safe policy was 1.15 s because backoff waits are counted; the fix bounds cost, not latency.

---

## D5 Trace Gap (Sub-Workflow Missing Context)

### Symptom
- **Trace checker / CLI:** `eval-runner trace-check --input <traces.json> --expect-linked` exits `1`, reporting `subworkflow_orphan > 0`, `all_subworkflow_linked=false`, and `orphan_traces` listing root traces created by `n8n-mock-workflow:n8n.subworkflow.classify`.
- **Alert:** No pass-rate alert fires because responses still succeed (`200 OK`); detection relies on `eval_drill_fault{fault="drop_subworkflow_context"} == 1` and `eval-runner trace-check`.
- **Grafana (`AI Quality`):** **Drill Faults Active** shows `1` (`eval_drill_fault{fault="drop_subworkflow_context"} == 1`).
- **Jaeger (`svc/jaeger`):** `n8n-ai-eval-gate` traces contain `eval.run` -> `eval.case` -> `gen_ai.chat` -> `n8n.webhook`, but `n8n.subworkflow.classify` is missing from that trace and appears in separate single-span orphan traces under service `n8n-mock-workflow`.

### Diagnosis
Run the local drill script (starts a local OTLP collector and runs `eval-runner trace-check`):
```bash
MODE=local PHASE=reproduce ./scripts/drills/d5.sh
```

In `k3d`, query Prometheus, Jaeger `/api/traces`, `trace-check`, and logs:
```bash
kubectl -n monitoring port-forward --address 127.0.0.1 svc/kp-stack-prometheus 19091:9090 &
curl -sfG --data-urlencode 'query=eval_drill_fault{fault="drop_subworkflow_context"}' http://127.0.0.1:19091/api/v1/query

kubectl -n eval-gate port-forward --address 127.0.0.1 svc/jaeger 16686:16686 &
curl -sf 'http://127.0.0.1:16686/api/traces?service=n8n-mock-workflow&limit=25' > /tmp/d5-traces.json
node dist/cli.js trace-check --input /tmp/d5-traces.json --expect-linked

kubectl -n eval-gate logs deploy/eval-gate --tail=200 | grep -E 'DRILL FAULT ACTIVE: drop_subworkflow_context|drop_subworkflow_context=true'
kubectl -n eval-gate logs deploy/otel-collector --tail=100 | grep -E 'n8n\.subworkflow\.classify|n8n-mock-workflow'
```

### Root cause
With `--drop-subworkflow-context` / `MOCK_DROP_SUBWORKFLOW_CONTEXT=1`, `src/providers/mockServer.ts` omits `traceparent` (and `tracestate`) on the internal HTTP POST from `/v1/respond` (`n8n.webhook`) to `/v1/subworkflow` (`n8n.subworkflow.classify`). Because `parseTraceparent` receives no header, the sub-workflow starts a new root trace (`n8n.context_propagated=false`).

### Fix
Restore W3C trace context propagation on the sub-workflow hop (`MOCK_DROP_SUBWORKFLOW_CONTEXT=0` or unset):
```bash
# Local
MODE=local PHASE=fix ./scripts/drills/d5.sh

# k3d cluster
kubectl -n eval-gate set env deployment/eval-gate MOCK_DROP_SUBWORKFLOW_CONTEXT=0
kubectl -n eval-gate rollout status deployment/eval-gate --timeout=120s
```
Expected result: `eval-runner trace-check --input <traces.json> --expect-linked` exits `0` with `subworkflow_orphan=0`, `orphan_traces=[]`, `all_subworkflow_linked=true`, and `eval_drill_fault{fault="drop_subworkflow_context"} == 0`.

### Prevention
- `src/providers/mockServer.ts` defaults `dropSubworkflowContext` to `false` and forwards `webhookSpan.traceparent` (and `tracestate`) on `/v1/subworkflow`.
- `eval-runner trace-check` (`src/telemetry/traceCheck.ts`) validates span parent linkage on both OTLP JSON and Jaeger `/api/traces` JSON.
- Vitest tests in `test/telemetry.test.ts`, `test/traceCheck.test.ts`, and `test/drills.test.ts` assert context propagation on/off against a local OTLP collector and test `analyzeTraces` on both OTLP and Jaeger payloads.

### Evidence paths
- Local: `evidence/2026-12-10-build-d5-local.txt`
- Live k3d evidence (the maintainer, 10 Dec 09:43 GMT): `evidence/2026-12-10-d5-k3d-both.txt`, `evidence/2026-12-10-verify-d5-k3d-run.txt`. Measured: context dropped -> Jaeger 12 traces, 10 orphan `n8n.subworkflow.classify` root traces, 0/10 linked; context propagated -> 2 traces, 0 orphans, 40/40 sub-workflow spans linked under `eval.run`.

---

## Latency flake in ci-local e2e (10 Dec)

### Symptom
- Under host load (while `docker build` was running on 10 Dec), `test/ciLocal.e2e.test.ts` failed `2` of `21` full `npm test` runs on the `baseline` scenario (`scripts/ci-local.sh` exited `1` instead of `0`).
- Local `eval-runner run` `p95` latency rose to `31-38 ms` on a loaded box against the older single-run baseline (`19 ms`, gate limit `max(19 * 2, 50) = 50 ms`).

### Diagnosis
Run the local CI check and inspect the recorded multi-run baseline:
```bash
./scripts/ci-local.sh
npm test
```
Compare `baseline/baseline.json` (`p95_latency_runs_ms`, `p95_latency_ms`, `p95_latency_median_ms`) against `run.json` `latency_ms.p95`. When `test/ciLocal.e2e.test.ts` fails, it prints `scripts/ci-local.sh` stdout and stderr directly.

### Root cause
1. Day 5/Day 4 D5 tracing added a real internal HTTP hop (`/v1/respond` -> `/v1/subworkflow`) per case in `src/providers/mockServer.ts`, raising local `p95` latency from `~19 ms` to `~16-33 ms` (and `31-38 ms` under Docker build contention).
2. `baseline/baseline.json` was previously a single-run sample (`19 ms`), giving a tight `50 ms` gate floor (`max(19 * 2, 50) = 50 ms`) with no multi-run headroom.

### Fix
1. Added multi-run baseline recording (`eval-runner gate baseline --repeat-runs` / repeated `--run` flags) and `scripts/record-baseline.sh` (`RUNS=5` default, grading and judging every run).
2. Re-recorded `baseline/baseline.json` over `N=5` local runs (`p95_latency_runs_ms: [31, 15, 15, 18, 18]`, `p95_latency_ms: 31`, `p95_latency_median_ms: 18`), raising the default local gate limit to `max(31 * 2, 50) = 62 ms` while keeping the committed baseline strict.
3. Separated deterministic latency-threshold boundary tests (`test/gate.test.ts` with synthetic timings) from functional `ci-local` pass/fail verification (`test/ciLocal.e2e.test.ts` uses a temp baseline override with wide latency limits), while printing `ci-local.sh` output on any failure.

### Prevention
- Always record baselines across multiple runs (`scripts/record-baseline.sh`) in the target environment after topology changes (such as adding an HTTP hop).
- Keep separate environment baselines (`baseline/baseline.json` for local/CI vs `baseline/baseline-k3d.json` for inside the k3d pod).

### Evidence paths
- Initial flake capture (10 Dec): `evidence/2026-12-10-verify-npm-test-fail1.txt`
- Multi-run baseline recording (11 Dec, N=5): `evidence/2026-12-11-build-fix2-record-baseline.txt` (superseding `evidence/2026-12-11-build-record-baseline.txt` and `evidence/2026-12-11-build-fix1-record-baseline.txt`)
- Repeated test verification (11 Dec, 5x `npm test`): `evidence/2026-12-11-build-fix2-npm-test-x5.txt` (and prior `10x` / `5x`: `evidence/2026-12-11-build-npm-test-x10.txt`, `evidence/2026-12-11-build-fix1-npm-test-x5.txt`)
