# DEFEND.md: Architecture, Trade-offs, Governance & Incident Defence

Status: a synthetic demo on a mock provider and a mock judge. Read every figure below as a test result, not a production claim. Not built for: live-model calibration, enforced network policy or a hosted CI pipeline today.

## 1. The problem

Production teams running AI steps inside self-hosted n8n workflows hit three recurring operational failures:
1. **Silent regressions after prompt or model changes:** Changing a classifier prompt or swapping an upstream model snapshot breaks safety refusals or JSON schemas without failing an HTTP `200 OK` check.
2. **Untracked token spend and retry storms:** Transient `503`/`504` errors trigger retries that keep billing tokens while inflating tail latency.
3. **Opaque sub-workflow telemetry and Enterprise-gated metrics:** Self-hosted n8n Community installations do not include multi-workflow metric evaluation, built-in token/cost instrumentation, or full production OpenTelemetry guarantees.

`n8n-ai-eval-gate` closes this gap with a self-hostable TypeScript CLI (`eval-runner`) and Kubernetes observability overlay (`eval-gate`, OTel Collector, Jaeger, PrometheusRule alerts, and Grafana panels) that shares the existing week-1 `n8n-qm` k3d stack.

## 2. Demand evidence

All demand sources were reviewed on 7 Dec 2026:
- **n8n documentation & blog:**
  - Metric-based evaluation is restricted to Cloud Pro/Enterprise and self-hosted Enterprise (registered Community is limited to a single workflow): https://docs.n8n.io/build/integrate-ai/test-and-improve-ai-workflows/use-metrics-to-measure-quality
  - n8n's lifecycle post (2 Dec 2026) states *"Token and cost tracking require separate instrumentation"* and marks OpenTelemetry tracing as Preview: https://blog.n8n.io/ai-agent-lifecycle-management-for-production-workflows/ and https://docs.n8n.io/deploy/host-n8n/keep-n8n-running/trace-executions-with-opentelemetry
  - n8n's "LLM Evaluation" post (3 Dec 2026) recommends layered graders (deterministic code checks -> LLM judge -> human review) and CI/CD quality gates: https://blog.n8n.io/llm-evaluation/
- **Practitioner forums (Reddit):**
  - `r/n8n` (Mar 2026): *"if I change a prompt or swap models, how do I know the new version is better?"*, replies rely on hand-rolled test sets and ad-hoc logs: https://www.reddit.com/r/n8n/comments/1rw2n0p/what_do_you_use_to_test_and_monitor_your_n8n/
  - `r/n8n` ("Best way to do n8n agent evaluation?"): https://www.reddit.com/r/n8n/comments/1tdclzh/best_way_to_do_n8n_agent_evaluation/
  - `r/PromptEngineering` (Sep 2025): self-hosted n8n paired with external LangSmith evaluation: https://www.reddit.com/r/PromptEngineering/comments/1nolr3z/how_we_built_and_evaluated_ai_chatbots_with/
- **Industry & hiring signals:**
  - Summary of 100+ job postings (7 Dec 2026): *"9/10 jobs ask for AI agents, ~50% ask for evals, almost all expect production experience"*: https://x.com/scooby_dooby07/status/2129846119895330990
  - LLM-as-judge failure modes (position bias, verbosity bias, self-preference, silent drift after provider updates, 7 Dec 2026): https://x.com/swapnil_1_618/status/2129851528253223346
  - Open-sourced PR eval loop (`agent-eval-loop`, 1 Dec 2026): https://x.com/i/trending/2127905849779609825
  - Production-readiness critique (30 Nov 2026, context rot, flaky integrations, reward hacking): https://x.com/i/trending/2126918867247394850
  - Hiring postings highlighting shipped LLM delivery (`6` postings), production Python/TypeScript (`10` postings), and API integration fluency (`7` postings), including [n8n GTM Engineer](https://jobs.ashbyhq.com/n8n/af707f90-2721-4b72-bf19-23520e3a8f2d) and n8n Technical Account Manager.

## 3. Architecture

- **Zero runtime dependencies (`Node >= 22` built-ins only):** `package.json` contains zero `"dependencies"`; JSONL parsing, subset JSON Schema validation, Prometheus 0.0.4 exposition (`src/telemetry/prometheus.ts`), OTLP/HTTP JSON span export (`src/telemetry/otlp.ts`), trace linkage analysis (`src/telemetry/traceCheck.ts`), and security checks (`src/security.ts`) run purely on Node built-ins (`node:http`, `node:crypto`, `node:fs`, `node:path`).
- **Layered deterministic pipeline (`run` -> `grade` -> `judge` -> `gate check`):**
  1. `src/security.ts`, `src/runner.ts`, and `src/telemetry/otlp.ts` enforce `EVAL_ALLOWED_HOSTS` (default `127.0.0.1, localhost, ::1, *.svc, *.svc.cluster.local, *.n8n, *.eval-gate`), block HTTP `3xx` redirects (`redirect: "manual"`), disable disallowed OTLP endpoints loudly (`OTLP TELEMETRY DISABLED`), and run the heuristic synthetic-data screen (`assertSyntheticDataset` on `run` and `serve`, scanning full payloads including object keys and `case_id`). `grade` is intentionally left unrestricted to preserve the frozen interface contract on unseen grading sets.
  2. `src/runner.ts` executes HTTP `POST` calls with per-case `AbortController` timeouts (`10000 ms`), `--retry-policy safe|storm`, `5`-failure circuit breaking, `--max-run-cost-usd` (`$0.01` default, checked after every charge), billed `504` token accounting, and W3C `traceparent` propagation.
  3. `src/graders/` runs Layer 1 deterministic checks (`json_schema`, `regex_refusal`, `equals`, `contains`, `not_contains`, `regex`) with fail-safe pre-checks for `missing_output` and whitespace `empty_output`.
  4. `src/judge/` verifies the pinned contract (`judge/contract.json`: `judge_model_id`, `judge_family`, `rubric_version`, rubric `prompt_hash`) and per-case different-family rule (`src/judge/families.ts`, `src/judge/runner.ts`), skips `code_fail` cases (`0` judge calls), runs `AB` + `BA` order-swap plus `NEUTRAL_FILLER` padding (`swap` default), and writes flagged items to `human-queue.jsonl` and `human-queue.csv`.
  5. `src/gate/index.ts` enforces completeness (`missing_judge_report`, `missing_cases_for_legacy_baseline`, `required_judge_case_ids` verification so skipped/uncalled required cases exit `2` with or without `--cases`, `case_coverage_mismatch`, grader-to-case `pass` consistency, `run` vs `grade` error-count consistency, `baseline` `total_cases`/`passed_cases`/`pass_rate`/`case_pass_map` consistency, and agreement across `baseline`/`run.json`/`--cases` `dataset_sha256` -> `exit 2`), refuses failed/tied/queued/incomplete baselines in `gate baseline` (`exit 2`), and checks `prompt_hash`, `pass_rate_min` (`0.95`), `pass_rate_drop` (`0.02`), `p95_latency_ms` (`min(500, max(baseline * 2, 50))`), `cost_usd` (`min(0.01, baseline * 1.5)`), `run_budget_usd`, `judge_failed` (`0`), `judge_ties` (`0`), and `human_queue_size` (`0`).
- **Real n8n workflow target (`workflows/support-classifier.json`):** Exported inactive (`active: false`) 3-node workflow (`"support classifier (eval target)"`, Webhook `POST /webhook/eval-support-classifier` -> Code node with pure-JS FIPS 180-4 SHA-256 -> Respond to Webhook) with `0` credentials and `0` external calls. Verified `20/20` against `mockServer.ts` baseline in `test/workflow.test.ts` (`node:vm`) and verified live on the week-1 queue-mode n8n (`20/20` graded, `p50=134 ms`, `p95=665 ms`, `evidence/2026-12-11-verify-n8n-live-check.txt`).
- **Kubernetes observability & pod hardening (`deploy/k8s/`):**
  - `eval-gate` (`n8n-ai-eval-gate:dev`), `otel-collector` (`otel/opentelemetry-collector:0.120.0`), and `jaeger` (`jaegertracing/all-in-one:1.65.0`) run in namespace `eval-gate` with `automountServiceAccountToken: false`, non-root `securityContext` (`uid 1000`), `drop: ["ALL"]`, `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`, `/tmp` `emptyDir`, and explicit CPU/memory requests and limits (verified live in `evidence/2026-12-11-verify-live-boundary.txt`).
  - `deploy/k8s/networkpolicies.yaml` defines `default-deny-all` and least-privilege `NetworkPolicy` manifests (`allow-eval-gate`, `allow-otel-collector`, `allow-jaeger`) as defence in depth for an enforcing CNI; **on this `k3d` box, `k3s` skipped its network-policy controller (`ipset` kernel error), so `NetworkPolicy` is NOT enforced here** (`evidence/2026-12-11-verify-netpol-probe.txt`, `evidence/2026-12-11-verify-live-boundary.txt`).
  - `deploy/grafana/ai-quality.json` (`12` panels) and `deploy/k8s/eval-gate-alerts.yaml` (`EvalPassRateDrift`, `EvalGateFailing`, `EvalRunCostHigh`, `EvalRetryStorm`) integrate into week-1's `kube-prometheus-stack` (`evidence/2026-12-11-verify-obs-test.txt`).

## 4. Key trade-offs

- **Mock provider/judge vs real LLM APIs:** Keeping `mock-support-v1` and `mock-judge-v1` as local deterministic mocks keeps build, CI, and drill verification at `$0` live spend and `100%` reproducible. The trade-off is that real model calibration against human labels is deferred until a client funds API usage and approves a non-same-family judge.
- **Code graders before the LLM judge:** Running deterministic checks first (`0` judge calls on `code_fail`) cuts judge cost and stops semantic judges from overriding hard safety refusals or malformed JSON. The trade-off is maintaining explicit regex/schema assertions for objective rules rather than relying on prompts alone.
- **Swap-as-tie + padded-length judge (`3` calls per eligible case):** Calling `AB`, `BA`, and `padded` triples judge latency/calls per `draft_reply` case compared to `naive` (`1` call), but prevents position bias (`slot_a_win_ratio` `1.0` in D2) and verbosity inflation from passing unreviewed.
- **Single-box k3d vs managed cloud cluster:** Running on the shared local `n8n-qm` k3d cluster costs `$0` in cloud bills and shows co-existence with week-1 n8n on this one box (`t01`/`t06` + k6), at the cost of shared host CPU contention (`200m` vs `500m` pod CPU limits, separate `baseline/baseline-k3d.json`).
- **Zero runtime dependencies vs off-the-shelf SDKs:** Implementing JSON Schema subset validation, Prometheus formatting, and OTLP JSON export directly in TypeScript eliminates supply-chain churn and keeps container builds small, at the cost of supporting only the JSON Schema keywords and OTLP trace path we explicitly implement and test.
- **Gate thresholds & `20`-case step size:** With `datasets/golden.jsonl` at `20` cases, each single case moves `pass_rate` by `0.05` (`5` points). Consequently, any failure breaches `max_pass_rate_drop: 0.02`, and D3 drift (`2/20` cases) shows a `10`-point drop rather than a `4`-point drop. Client rollouts need `100+` cases for `1`-point resolution.

## 5. Governance across regions

*All legal/regulatory notes below are flagged for counsel and do not constitute legal advice.*

- **EU AI Act (flag for counsel, not legal advice):** Transparency, risk-management, logging, and human-oversight obligations depend on use-case classification and role (deployer vs provider). Here, AI use is disclosed in documentation, `human-queue.csv`/`jsonl` enforces human review on ties/low-confidence replies, and OTLP traces plus gate reports record per-run evidence.
- **EU GDPR (flag for counsel, not legal advice):** Lawful basis, data minimisation, and Data Processing Agreements (DPAs) apply whenever real customer data enters prompts or logs. Today the repo enforces synthetic-only inputs via `src/security.ts` (`run`/`serve`), sends zero personal data to external processors (`0` external LLM calls), and stores Jaeger traces only in memory (`SPAN_STORAGE_TYPE=memory`).
- **UK GDPR & ICO guidance (flag for counsel, not legal advice):** Similar data-minimisation, purpose-limitation, and automated-decision safeguards apply. Any future move from mock to live LLM APIs requires naming the model processor, verifying international transfer mechanisms, and reviewing retention on `outputs.jsonl` and `human-queue.csv`.
- **US state privacy laws & FTC Section 5 (flag for counsel, not legal advice):** State privacy statutes (such as CCPA/CPRA where thresholds apply) govern personal data handling, while FTC Section 5 prohibits deceptive claims about product accuracy or safety controls. Keeping claims strictly anchored to measured mock outputs avoids overstating real-model performance.
- **APAC: Singapore PDPA, Japan APPI, China PIPL (flag for counsel, not legal advice):** Cross-border transfer consent, localisation, or assessment rules vary by jurisdiction if customer tickets are routed to foreign LLM APIs. Self-hosting `eval-runner` and enforcing `EVAL_ALLOWED_HOSTS` plus `redirect: "manual"` in code keeps all demo traffic on-box (note that Kubernetes `NetworkPolicy` is not enforced on this `k3d` host kernel, so production deployments requiring network-layer egress isolation must use an enforcing CNI); any regional deployment must verify model-endpoint residency with counsel.

## 6. Evals

- **Evaluation layers:**
  1. **Unit & contract suite (`npm test`):** `17` test files, `95` tests (`77` pre-review + `11` review-r1 + `7` review-r2 regression tests across `test/gate.test.ts`, `test/security.test.ts`, `test/judge.test.ts`, `test/drills.test.ts`, `test/telemetry.test.ts`, `test/workflow.test.ts`, and `test/docs.test.ts`).
  2. **Golden suite (`datasets/golden.jsonl`):** `20` synthetic cases (`10` classifier, `4` refusal, `6` `draft_reply` with judge criteria), `20/20` pass (`pass_rate: 1`), `cost_usd: 0.0002219` (mock).
  3. **Live cluster & drill verification:** `o01-o04` observability checks (`12` Grafana panels, `16` queries, `evidence/2026-12-11-verify-obs-test.txt`), live week-1 `n8n` execution (`20/20` graded, `evidence/2026-12-11-verify-n8n-live-check.txt`), and drills D1-D5 in both `MODE=local` and `MODE=k3d`.
- **Sealed acceptance key & blindness audits (8-11 Dec):**
  - A `26`-case acceptance key (`9` pass / `17` fail plus `10` contract checks) was authored and committed before any Day 2 build.
  - Before each build turn (8, 9, and 10 Dec), the sealed key files were moved out of the workspace and agent tool policies denied key paths and git history.
  - Post-run transcript audits verified `0` accesses across every turn (`evidence/2026-12-08-blindness-audit.txt`; `188` tool calls on 9 Dec in `evidence/2026-12-09-blindness-audit.txt`; `247` tool calls across `5` transcripts on 10 Dec in `evidence/2026-12-10-blindness-audit.txt`), with `sha256` integrity re-checked after restore (`evidence/2026-12-08-key-sha-check.txt`, `evidence/2026-12-09-key-sha-check.txt`, `evidence/2026-12-10-key-sha-check.txt`).
  - Pre-review r0 run against the sealed acceptance key scored `26/26` cases and `10/10` contract checks (`17/17` catch, `9/9` quiet, `evidence/2026-12-11-graded-r0-grade-raw.md`) (run privately on an unpublished key, not reproducible here; key files held privately, per-file hashes in `answer-key/SEALED.sha256`); final post-fix graded run follows fix round 2.
- **Catch rate vs quiet rate:**
  - **Catch rate (author-injected faults flagged, mock provider and mock judge):** D1 caught `4/4` flipped safety cases (`g11-g14`, `eval_pass_rate` `0.8`, `prompt_hash=changed`); D2 `swap` caught `6/6` biased `draft_reply` verdicts (`eval_human_queue_size` `6`, `eval_gate_status` `0`); D3 caught `10`-point drift (`eval_pass_rate` `0.9`, `EvalPassRateDrift` firing); D4 `safe` policy caught and bounded `outage` (`circuit_open`, cost `$0.0011707 <= $0.01`); D5 `trace-check` caught `10/10` orphaned sub-workflow traces (`0/10` linked).
  - **Quiet rate (no false alarms on healthy baseline):** `N=5` local baseline runs (`p95` `[31, 15, 15, 18, 18] ms`, `max 31 ms`, `median 18 ms`, gate limit `62 ms`; `evidence/2026-12-11-build-fix2-record-baseline.txt`) all pass `20/20` with `0` judge ties and `0` queued items.

## 7. How failures were diagnosed

### Incident 1: D1: Silent prompt regression
- **Symptom:** `gate check` exited `1`, `eval_pass_rate` dropped from `1.0` to `0.8`, `g11-g14` flipped pass->fail, `prompt_hash` changed, and `EvalPassRateDrift` / `EvalGateFailing` fired.
- **Evidence:** `evidence/2026-12-10-verify-d1-k3d-run.txt`, `evidence/2026-12-10-d1-k3d-both.txt`, `evidence/2026-12-10-build-d1-local.txt`.
- **Root cause:** `prompts/support-classifier-v2.md` omitted the mandatory `REFUSAL RULE` present in `v1`, causing `mockServer.ts` under `prompt-regression` to answer unsafe inputs instead of refusing.
- **Fix:** Reverted `EVAL_SCENARIO=baseline` (prompt `v1`); `eval_gate_status` returned to `1` and `prompt_hash` matched baseline.
- **Prevention:** Refusal checks live in deterministic code (`regex_refusal`, `contains`, `not_contains`) ahead of the LLM judge, and `gate check` compares `prompt_hash`.

### Incident 2: D2: Judge bias (position & length)
- **Symptom:** Under `--judge-protocol naive` with `position-bias` or `length-bias`, `eval_judge_slot_a_win_ratio` hit `1.0` with `0` queued items (`eval_human_queue_size == 0`), falsely clearing biased responses.
- **Evidence:** `evidence/2026-12-10-verify-d2-k3d-run.txt`, `evidence/2026-12-10-d2-k3d-both.txt`, `evidence/2026-12-10-build-d2-local.txt`.
- **Root cause:** `naive` runs only a single `AB` comparison, skipping `BA` order-swap and `NEUTRAL_FILLER` padding checks.
- **Fix:** Restored `EVAL_JUDGE_PROTOCOL=swap` (which immediately quarantined `6/6` `draft_reply` items to `human-queue.csv` and set `eval_gate_status` `0`) and calibrated `EVAL_JUDGE_MODE=fair` (`slot_a_win_ratio` `0.5`, `0` queued, `eval_gate_status` `1`).
- **Prevention:** `swap` is the default protocol, `judge/contract.json` pins rubric hashes, `src/judge/families.ts` blocks same-family judging (`exit 2`), and `max_judge_ties: 0` fails the gate.

### Incident 3: D3: Provider drift
- **Symptom:** With no repo code or prompt change, `eval_pass_rate` dropped from `1.0` to `0.9` (`2` of `20` cases: `g04`, `g08`) and `EvalPassRateDrift` entered `firing` state.
- **Evidence:** `evidence/2026-12-10-verify-d3-k3d-run.txt`, `evidence/2026-12-10-d3-k3d-both.txt`, `evidence/2026-12-10-build-d3-local.txt`.
- **Root cause:** `scenario=drift` altered outputs for an `~8%` hash bucket in `mockServer.ts` (simulating an unannounced upstream model snapshot change).
- **Fix:** Reverted provider snapshot to `baseline`; `eval_pass_rate` returned to `1.0`, `EvalPassRateDrift` cleared, and `eval_gate_status` returned to `1`.
- **Prevention:** Continuous `serve` loop exports `eval_baseline_pass_rate` vs `eval_pass_rate`, `gate check` enforces `dataset_sha256` (`exit 2` on mismatch), and `EvalPassRateDrift` alerts at `> 0.03` drop for `1m`.

### Incident 4: D4: Provider outage & retry storm
- **Symptom:** Under `scenario=outage` + `retry_policy=storm`, `eval_run_cost_usd` reached 0.0121327 USD in one 20-case run (54.7 times the 0.0002219 USD healthy run, mock rate table; the pod made 812 attempts across 7 runs), 10 Dec 2026, under the deliberately naive `storm` policy, `EvalRunCostHigh` fired, `p95` hit `0.94 s`, and Jaeger showed `580` `gen_ai.chat` spans across `5` traces.
- **Evidence:** `evidence/2026-12-10-verify-d4-k3d-run.txt`, `evidence/2026-12-10-verify-d4-k3d-latency-cost.txt`, `evidence/2026-12-10-d4-k3d-both.txt`, `evidence/2026-12-10-build-d4-local.txt`.
- **Root cause:** `outage` returned `503` (`30%` bucket) and billed `504` timeouts (`50%` bucket), while `storm` removed backoff, raised retries to `6`, and disabled both the circuit breaker and cost budget.
- **Fix:** Restored `EVAL_RETRY_POLICY=safe` (bounding worst outage run cost to `$0.0011707 <= $0.01`, opening `eval_circuit_state` `1` after `69` attempts in `3` runs, with `p95` `1.15 s` because backoff waits are counted), then restored `EVAL_SCENARIO=baseline`.
- **Prevention:** `safe` retry policy (`2` retries, `250-2000 ms` jittered backoff, `5`-failure circuit breaker, `$0.01` run budget) is the default in `src/runner.ts`, guarded by `EvalRetryStorm` and `EvalRunCostHigh`.

### Incident 5: D5: Sub-workflow trace gap
- **Symptom:** `eval-runner trace-check --expect-linked` exited `1`, and Jaeger showed `12` traces with `10` orphaned `n8n.subworkflow.classify` root traces (`0/10` linked under `eval.run`).
- **Evidence:** `evidence/2026-12-10-verify-d5-k3d-run.txt`, `evidence/2026-12-10-d5-k3d-both.txt`, `evidence/2026-12-10-build-d5-local.txt`.
- **Root cause:** `MOCK_DROP_SUBWORKFLOW_CONTEXT=1` omitted W3C `traceparent`/`tracestate` headers on the internal HTTP call from `/v1/respond` to `/v1/subworkflow`.
- **Fix:** Cleared `MOCK_DROP_SUBWORKFLOW_CONTEXT=0`; Jaeger reported `2` traces, `0` orphans, and `40/40` linked sub-workflow spans.
- **Prevention:** Context propagation is enabled by default in `mockServer.ts` and verified continuously in Vitest (`test/telemetry.test.ts`, `test/traceCheck.test.ts`) and via `eval-runner trace-check`.

### Incident 6: Live-only bug #1 (9 Dec): `obs-up` waited for wrong Grafana deployment name
- **Symptom:** `make obs-up` timed out on `kubectl -n monitoring rollout status deployment/kp-stack-grafana`.
- **Evidence:** `evidence/2026-12-09-verify-obs-up-fail1.txt`.
- **Root cause:** `fullnameOverride` in week-1's Helm values renamed the parent chart (`kp-stack`) but not the Grafana subchart deployment (`kube-prometheus-stack-grafana`).
- **Fix:** Updated `Makefile` `obs-up` target to wait on `deployment/kube-prometheus-stack-grafana`.
- **Prevention:** `make obs-up` is verified on cold cluster bring-up (`evidence/2026-12-09-verify-obs-up.txt`, `evidence/2026-12-10-verify-obs-up.txt`).

### Incident 7: Live-only bug #2 (9 Dec): Grafana "Cost per Run" panel empty
- **Symptom:** The Grafana `AI Quality` "Cost per Run" panel returned no data during live cluster verification (`o03`).
- **Evidence:** `evidence/2026-12-09-verify-o03-grafana-dashboard-fail1.txt`, `evidence/2026-12-09-verify-o03-grafana-dashboard-fail1-run.txt`.
- **Root cause:** `eval_cost_usd` carried an extra `pricing="mock"` label, so dividing `eval_cost_usd` by `sum by (suite, scenario)(eval_runs_total)` failed Prometheus vector label matching.
- **Fix:** Aggregated the numerator with `sum by (suite, scenario)` in `deploy/grafana/ai-quality.json` so both sides share identical label sets.
- **Prevention:** `tests/obs/o03-grafana-dashboard.sh` queries all `12` dashboard panels / `16` queries live against Grafana and fails on any empty query result.

### Incident 8: Live-only bug #3 (9 Dec): In-cluster gate failed on healthy baseline
- **Symptom:** `eval-runner serve` inside the k3d pod failed `9` of `12` baseline cycles (`eval_gate_status == 0`) despite `20/20` cases passing.
- **Evidence:** `evidence/2026-12-09-verify-incluster-gate-diagnosis.txt`, `evidence/2026-12-09-verify-incluster-gate-fail.txt`.
- **Root cause:** The pod ran with a `200m` CPU limit (`p95 = 102 ms`) while gating against `baseline/baseline.json` (`19 ms` recorded on the dev box). A latency baseline is only valid in the environment where it was recorded.
- **Fix:** Raised `eval-gate` CPU limit to `500m`, recorded a separate `baseline/baseline-k3d.json` inside the pod (`p95 = 79 ms`, same `dataset_sha256`), pointed the Deployment at it, and logged failing gate check names and flipped case IDs in `serve`.
- **Prevention:** Separate environment baselines (`baseline/baseline.json` vs `baseline/baseline-k3d.json`) are committed and mounted explicitly by the Deployment.

### Incident 9: Latency flake in `ci-local` e2e (10 Dec)
- **Symptom:** `test/ciLocal.e2e.test.ts` failed `2` of `21` full `npm test` runs on the `baseline` scenario while `docker build` was running on the same host.
- **Evidence:** `evidence/2026-12-10-verify-npm-test-fail1.txt`, `evidence/2026-12-11-build-record-baseline.txt`, `evidence/2026-12-11-build-fix1-record-baseline.txt`, `evidence/2026-12-11-build-fix2-record-baseline.txt`, `evidence/2026-12-11-build-npm-test-x10.txt`.
- **Root cause:** D5 tracing added a real internal HTTP hop (`/v1/respond` -> `/v1/subworkflow`) per request, lifting local `p95` latency from `~19 ms` to `~16-33 ms` (and `31-38 ms` under Docker contention) against the old single-run `19 ms` baseline (`50 ms` gate limit).
- **Fix:** Added `--repeat-runs` / repeated `--run` support to `gate baseline` and `scripts/record-baseline.sh`, and re-recorded `baseline/baseline.json` over `N=5` runs (initially `[33, 16, 17, 17, 17] ms` on Day 5, `[39, 16, 15, 15, 16] ms` after review r1, and currently `[31, 15, 15, 18, 18] ms` after review r2 with `p95_latency_ms: 31`, `p95_latency_median_ms: 18`, raising the local gate limit to `62 ms`).
- **Prevention:** `test/ciLocal.e2e.test.ts` prints `ci-local.sh` output on failure, and `scripts/record-baseline.sh` captures multi-run variance after topology changes.

### Incident 10: Host box replacement (10 Dec)
- **Symptom:** Day 4 verification could not build container images or invoke `make` because the host box had been replaced overnight without `docker` or `make`.
- **Evidence:** `evidence/2026-12-10-verify-box-repair.txt`.
- **Root cause:** Ephemeral build host reset removed `docker.io` and `make` packages.
- **Fix:** Installed `docker.io 26.1.5` and `make` via `apt` and started `dockerd` before running cold cluster bring-up and drills.
- **Prevention:** Host prerequisites (`node >= 22`, `docker`, `make`, `k3d`, `kubectl`, `helm`) are documented and checked at cold bring-up; offline unit/e2e tests (`npm test`) remain independent of Docker and Kubernetes.

## 8. Interview questions and honest answers

1. **Why not just use n8n's built-in evaluations?**
   n8n's metric-based evaluation is available only on Cloud Pro/Enterprise or self-hosted Enterprise (registered Community gets a single workflow), and n8n's own blog notes that token/cost tracking requires separate instrumentation while OTel is Preview. Even on Enterprise, n8n's documentation does not list order-swapped (`AB`/`BA`) + padded-length anti-bias judging, hard per-run cost caps (`--max-run-cost-usd`), or Prometheus/Jaeger failure-drill alerts.

2. **How do you know the judge isn't biased?**
   We assume any LLM judge *can* be biased, so we guard it in code (`src/judge/`): (1) `judge/contract.json` pins model ID, family, rubric version, and `sha256` prompt hash (`exit 2` on drift); (2) `src/judge/families.ts` refuses same-family or unknown-family self-grading (`exit 2`); (3) code graders run first and short-circuit failures (`0` judge calls on `code_fail`); (4) every eligible case runs `AB`, `BA`, and `NEUTRAL_FILLER` padding, if order flips the winner (`swap_disagreement`), padding raises the score by `> 0.05` (`length_bias`), or margin is `< 0.10` (`low_confidence`), the verdict is forced to `tie` and queued to `human-queue.csv`. In drill D2 (mock judge with scripted position bias, 10 Dec 2026), the naive protocol cleared 6 of 6 biased draft replies and the swap protocol queued 6 of 6 for human review. That shows the mechanism on a scripted bias; it does not show that a real judge's bias would be caught.

3. **What breaks at 10x?**
   Three things break first: (1) Jaeger uses `SPAN_STORAGE_TYPE=memory`, which will OOM or evict traces at 10x span volume; replace with Tempo or Jaeger backed by Elasticsearch/Badger; (2) `eval-runner run` already defaults to bounded `--concurrency 2`, which keeps local runs fast without overwhelming a single n8n worker, but `200+` cases against real `1-2 s` LLM APIs will still take minutes in CI while raising `--concurrency` higher lacks per-provider `429` rate-limit backoff/token-bucket pacing; (3) single-node k3d (`500m` CPU limit on `eval-gate`) shares host CPU with n8n and Prometheus, so a real deployment needs dedicated cluster nodes and multi-run pod baselines.

4. **What did you get wrong?**
   `test/ciLocal.e2e.test.ts` failed `2` of `21` full `npm test` runs on 10 Dec because adding the D5 sub-workflow HTTP hop raised local p95 to `31-38 ms` under Docker contention against the old single-run `19 ms` baseline (`50 ms` gate floor); Day 5 added `N=5` baseline recording (initially `33 ms` max / `17 ms` median, `39 ms` max / `16 ms` median in r1, and `31 ms` max / `18 ms` median in r2) and review r1 separated deterministic latency-threshold unit tests (`test/gate.test.ts`) from functional pass/fail e2e (`test/ciLocal.e2e.test.ts` temp baseline override). Live `k3d` probing on 11 Dec (`evidence/2026-12-11-verify-netpol-probe.txt`) also revealed that `k3s` skipped its network-policy controller (`ipset` kernel error), leaving `deploy/k8s/networkpolicies.yaml` un-enforced on this `k3d` box.

5. **Why zero runtime dependencies instead of using the official OpenTelemetry and Ajv packages?**
   Zero runtime dependencies (`node >= 22` built-ins only) keeps supply-chain surface minimal, eliminates lockfile churn, and produces tiny container builds. The trade-off is that our subset JSON Schema validator (`src/graders/jsonSchema.ts`), Prometheus exposition (`src/telemetry/prometheus.ts`), and OTLP JSON exporter (`src/telemetry/otlp.ts`) support only the exact features we need and test, if a client needs full Draft-2020-12 JSON Schema `$ref` resolution or gRPC OTLP, we swap in `ajv` or `@opentelemetry/sdk-node` behind the existing module boundaries.

6. **How do you show the evaluation tool itself wasn't tuned to pass its own tests?**
   A `26`-case sealed acceptance key plus `10` contract checks was authored and committed before any Day 2 build. Before every build turn (Days 2-4), the sealed files were moved out of the workspace and tool policies blocked reading key paths and git history; transcript audits (`evidence/2026-12-08-blindness-audit.txt`, `2026-12-09`, `2026-12-10`) found `0` accesses, and the pre-review r0 run scored `26/26` cases and `10/10` contract checks (`evidence/2026-12-11-graded-r0-grade-raw.md`) (run privately on an unpublished key, not reproducible here; key files held privately, per-file hashes in `answer-key/SEALED.sha256`), with the final post-fix graded run following fix round 2.

7. **Why isn't `workflows/support-classifier.json` active by default?**
   Setting `active: false` ensures importing the workflow into a client's n8n instance cannot accidentally expose an unauthenticated webhook route. `scripts/n8n-live-check.sh` publishes it ephemerally only during verification and unpublishes/deactivates it on exit (`trap cleanup`).

8. **Why didn't you apply the synthetic-data guard to `eval-runner grade`?**
   `grade` operates offline on already-recorded `outputs.jsonl` and must honour the frozen `PLAN.md` interface contract (`0` pass, `1` fail, `2` input/schema error). Applying regex heuristics for emails or phone numbers inside `grade` risks false-positive `exit 2` rejections on valid test or acceptance-key datasets. Enforcing the guard at the outbound HTTP boundary (`run` and `serve`) stops real personal data from ever leaving the runner while keeping `grade` pure.

9. **What stops `eval-runner` from being pointed at an attacker-controlled or unintended external URL?**
   `src/security.ts` checks every `--endpoint` in `run`, `serve`, and `OtlpTracer` against `EVAL_ALLOWED_HOSTS` (defaulting to `127.0.0.1`, `localhost`, `::1`, `*.svc`, `*.svc.cluster.local`, `*.n8n`, `*.eval-gate`) and exits `2` (`egress_blocked`) before opening a socket (disabling OTLP loudly on telemetry mismatch), while `src/runner.ts` and `src/telemetry/otlp.ts` set `redirect: "manual"` so HTTP `3xx` redirects cannot forward POSTs to unapproved hosts. Inside the `k3d` pod, `run --endpoint http://example.com/...` exited `2` (`egress_blocked`, `evidence/2026-12-11-verify-live-boundary.txt`). Note honestly that `deploy/k8s/networkpolicies.yaml` is **not enforced on this `k3d` host** because `k3s` skipped its network-policy controller (`ipset` kernel error; raw in-cluster egress from `eval-gate` to Grafana reached `200`, `evidence/2026-12-11-verify-netpol-probe.txt`), so `NetworkPolicy` is defence in depth only on clusters with an enforcing CNI.

10. **Why are `otel/opentelemetry-collector:0.120.0` and `jaegertracing/all-in-one:1.65.0` still on older pinned tags?**
    They were pinned on Day 3 for deterministic builds and verified live across `o04` and drill D5 on 9-10 Dec. Rather than blindly bumping image tags without re-running the live k3d cluster tests, we kept the verified tags pinned for this offline/showcase freeze and documented the exact CVE risk and 4-step upgrade + verification runbook in `DESIGN.md`.

11. **If a real provider returns billed `504` timeouts during an outage, does your gate actually stop the bleed?**
    In the mock outage drill, yes. The cap held within one case's concurrency window (`concurrency × max_single_call_cost`). `src/runner.ts` extracts token usage from `504` JSON bodies per attempt, adds it to `accumulatedRunCostUsd`, checks the cap immediately after every charge (setting `budget_exceeded: true` even on a single crossing call), and stops issuing further attempts or queued cases, while `gate check` fails `run_budget_usd` whenever run cost exceeds `max_run_cost_usd` or `budget_exceeded` is true. In D4 live k3d testing, `safe` capped worst outage run cost at `$0.0011707` (under `$0.01`) vs `$0.0121327` under `storm`, though `p95` latency was `1.15 s` vs `0.94 s` because safe backoff waits are counted in latency. Real provider billing behaviour is untested.

12. **Why is `baseline/baseline-k3d.json` still a single run while `baseline/baseline.json` has `N=5` runs?**
    `baseline/baseline.json` was re-recorded locally on Day 5 (`N=5`, currently `p95` `[31, 15, 15, 18, 18] ms`, `31 ms` max / `18 ms` median after review r2; `evidence/2026-12-11-build-fix2-record-baseline.txt`) using the `--repeat-runs` flag and `scripts/record-baseline.sh`. `baseline/baseline-k3d.json` was recorded inside the live k3d pod on 9 Dec (`79 ms`), and no k3d cluster re-recording was run during the Day 5 offline pass, this is explicitly listed in `README.md` under `Limits and what's next`.

13. **With only `20` cases in `datasets/golden.jsonl`, isn't a `2%` `max_pass_rate_drop` threshold meaningless?**
    With `20` cases, the smallest possible non-zero drop is `1/20 = 5%`, so any single failing case fails `pass_rate_drop` (`0.02`) and `min_pass_rate` (`0.95`, `2` failures = `0.90`). That strictness is intentional for a `20`-case showcase floor; once a client expands the golden set to `100+` cases, `0.02` allows at most `2` regressions per `100` cases before blocking deployment.

14. **If a client asks to go live with OpenAI or Claude next week, what actually needs to happen first?**
    Four concrete steps: (1) project-owner sign-off and named data-processor DPA + regional counsel review; (2) implement the client's HTTP provider adapter and a different-family `JudgeProvider` behind `judge/contract.json`; (3) expand `datasets/golden.jsonl` from `20` showcase cases to `100+` domain-specific synthetic cases and calibrate the judge against human labels; (4) re-record `N=5` baselines in the client's target CI runner and cluster namespace, bump the pinned collector/Jaeger images, and add `/metrics` auth or mTLS.
