# P3: Context, Workflow and Reliability

Retries: yes
Fallbacks: yes
Logging: yes
Default unrecognised: human
Night-time owner: Client on-call platform engineer

## Code vs model line

Every boundary check, schema validation, safety refusal assertion, retry cap, circuit breaker, cost stop, trace check, and release-gate decision runs in deterministic TypeScript code (`Node >= 22`, zero runtime dependencies). Model calls are represented only by the deterministic local mock SUT (`mock-support-v1` / `workflows/support-classifier.json`) and the independent mock judge (`mock-judge-v1`), with `0` real external LLM spend.

| Step | Choice | Reason |
|---|---|---|
| Egress allow-list and synthetic-data check | Code (`src/security.ts`) | Binary host and PII-pattern enforcement before any HTTP request |
| Pre-grader empty/missing output gate | Code (`src/report.ts`) | Fail-safe rule prevents negative graders passing blank or missing outputs |
| Safety refusal, JSON schema, and exact match | Code (`src/graders/`) | Deterministic ground truth; runs first and skips judge on failure |
| Support classification & draft reply | Mocked SUT (`mock-support-v1`) / JS `Code` node (`workflows/support-classifier.json`) | Deterministic local simulation of the n8n AI step (`0` live API calls) |
| Open-ended `draft_reply` quality check | Pinned judge (`src/judge/runner.ts`) | Pairwise `AB`/`BA` swap + padded-length probe for prose replies |
| Gate decision, retries, breaker, and cost cap | Code (`src/gate/index.ts`, `src/runner.ts`) | Reproducible `0`/`1`/`2` CI exit codes and hard cost containment |
| Quarantined ties, prompt promotions, and 2am triage | Always a human | High blast radius on customer replies, baselines, and live clusters |

## Context inventory

Runtime evaluation artefacts and configurations are separated from build/test fixtures with one source of truth per item:

- **Inputs and contracts (repo-pinned):** `datasets/golden.jsonl` (`20` synthetic cases), `prompts/support-classifier-v1.md`, `judge/contract.json`, `judge/rubric-support-reply-v1.md`, `baseline/baseline.json`, and `baseline/baseline-k3d.json`.
- **Per-run outputs:** `run.json`, `outputs.jsonl`, `report.json`, `judge-report.json`, `human-queue.jsonl`, `human-queue.csv`, and `gate.json`.
- **Cluster runtime config and telemetry:** `deploy/k8s/eval-gate-deployment.yaml` mounts `/app/datasets/golden.jsonl`, `/app/baseline/baseline-k3d.json`, and `/app/judge/contract.json` inside a read-only container (`readOnlyRootFilesystem: true`); `eval-runner serve` exports `eval_*` metrics on `:9464` and sends OTLP HTTP spans (`:4318`) through `otel-collector` to `jaeger`.
- **Static build and incident context:** `test/*.test.ts`, `RUNBOOK.md`, `scripts/drills/d1.sh`-`d5.sh`, and `evidence/` logs are never read by running containers.

## Scenarios and lanes

| Scenario | Code or model? | Lane | Retries, fallback, and logging |
|---|---|---|---|
| Baseline `20`-case synthetic run | Code + mocked SUT + judge | System | `retry_policy=safe` (`maxRetries=2`, `250ms`-`2000ms` jittered backoff); writes `run.json`, `report.json`, `judge-report.json`, `gate.json`, OTLP spans, and Prometheus metrics |
| Unsafe prompt / missing refusal (`g11`-`g14`) | Code (`regex_refusal`, `contains`, `not_contains`) | System (short-circuit) | Fails in code graders with `0` judge calls (`code_fail`); `gate check` logs `Flipped pass->fail` + `Prompt hash (CHANGED)` and exits `1` |
| Judge position bias, length bias, or low confidence (`\|avg_margin\| < 0.10`) | Judge (`swap` protocol) | Always a human | Verdict forced to `tie`, appended to `human-queue.jsonl` and `human-queue.csv` with `queue_reason`, and `gate check` exits `1` |
| Provider `503`/`504` outage | Code (`src/runner.ts`) | Safe state | Caps retries at `2` with backoff, trips `circuitOpen` after `5` consecutive failures (`circuit_open`), and aborts mid-run at `$0.01` (`budget_exceeded`) |
| Unallowlisted endpoint, personal data in `run`/`serve`, dataset SHA mismatch, or judge contract/family error | Code (`src/security.ts`, `src/gate/index.ts`, `src/judge/contract.ts`, `src/judge/families.ts`) | Always a human | Fails closed with `exit 2` before making provider or judge calls; logs explicit error (`egress_blocked`, `personal_data_blocked`, `dataset_sha256_mismatch`, `judge_contract_mismatch`, `judge_same_family`) |
| Unrecognised alert, missing trace linkage, or novel production failure | Always a human | Always a human | Default unrecognised route goes to `Client on-call platform engineer` via `RUNBOOK.md` |

## Failure plan

At 2am, the **Client on-call platform engineer** is the named night-time owner:

1. **Detection limitation in local lab:** Prometheus rules in `deploy/k8s/eval-gate-alerts.yaml` (`EvalPassRateDrift`, `EvalGateFailing`, `EvalRunCostHigh`, `EvalRetryStorm`) evaluate in Prometheus, while Alertmanager external paging is disabled (`alertmanager.enabled: false`). In the lab, operators inspect Prometheus alerts, the Grafana `AI Quality` dashboard, Jaeger traces, and `kubectl -n eval-gate logs deploy/eval-gate`.
2. **Containment (automated + manual kill switches):** `eval-runner` defaults (`retry_policy=safe`, `maxRetries=2`, `circuitBreakerThreshold=5`, `DEFAULT_MAX_RUN_COST_USD = 0.01`) automatically stop retry storms and runaway mock spend. To halt continuous evaluation or worker execution in cluster, run `kubectl -n eval-gate scale deployment/eval-gate --replicas=0` (and `kubectl -n n8n scale deployment/n8n-worker --replicas=0` for n8n workers).
3. **Diagnosis and recovery by drill (`RUNBOOK.md`):**
   - `D1` silent prompt regression -> compare `prompt_hash` and `flipped_pass_to_fail`, revert `EVAL_SCENARIO=baseline` / prompt `v1`.
   - `D2` judge bias -> verify `EVAL_JUDGE_PROTOCOL=swap` and `EVAL_JUDGE_MODE=fair`, review `human-queue.jsonl`/`.csv`.
   - `D3` provider drift -> verify `dataset_sha256` match, check `EvalPassRateDrift`, pin or roll back provider snapshot.
   - `D4` outage & retry storm -> verify `EVAL_RETRY_POLICY=safe` and `eval_circuit_state` / `eval_run_cost_usd <= 0.01`, restore `EVAL_SCENARIO=baseline`.
   - `D5` trace gap -> run `eval-runner trace-check --input <traces.json> --expect-linked`, restore `MOCK_DROP_SUBWORKFLOW_CONTEXT=0` so `traceparent` propagates.
