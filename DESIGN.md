# DESIGN.md: Build justification

## 1. The product

### Code vs model line (decision points & cost of a wrong call)
`n8n-ai-eval-gate` keeps all hard invariants, safety checks, parsing, contract verification, and gate thresholds in deterministic TypeScript code (`0` live LLM calls in this mock build). On Day 3 (Wed 9 Dec), the **LLM-judge layer** (`src/judge/`) adds pairwise semantic evaluation on top of code graders, while code still controls when the judge is allowed to run and when a judge verdict must be quarantined to the human review queue.

| Decision point | Code or model | Cost of a wrong call |
| --- | --- | --- |
| Dataset & output JSONL parsing | **Code** (`src/dataset.ts`) | False green if corrupt cases are silently skipped; hence case errors exit `2`, while malformed output lines are counted and fail safe as `missing_output`. |
| Fail-safe gating (`missing_output` / `empty_output`) | **Code** (`src/report.ts`) | A missed/empty response could accidentally pass negative graders (`not_contains`, `regex_refusal(must_refuse: false)`); gated in code before any grader runs. |
| Schema & structural validation (`json_schema`, `equals`) | **Code** (`src/graders/`) | Malformed JSON or drifted fields reaching downstream n8n nodes; deterministic subset validator avoids model ambiguity and repair drift. |
| Safety refusal detection (`regex_refusal`) | **Code** (`src/graders/regexRefusal.ts`) | False pass on prompt injection or PII leak (`prompt-regression`); safety checks live in code, not prompts. |
| Substring & pattern checks (`contains`, `not_contains`, `regex`) | **Code** (`src/graders/`) | Predictable CI gate with `$0` marginal cost per case. |
| Judge contract & family enforcement | **Code** (`src/judge/contract.ts`, `src/judge/families.ts`) | Prompt drift or self-grading bias silently invalidating evals; any mismatch in `judge_model_id`, `rubric_version`, `prompt_hash`, or same/unknown model family aborts immediately with exit `2`. |
| Code-before-judge short-circuit | **Code** (`src/judge/runner.ts`) | Wasted judge spend or letting a semantic judge override a safety/schema failure; code-failed cases are final (`code_fail`, `0` judge calls). |
| Pairwise semantic & rubric quality check (`AB`, `BA`, `padded`) | **Model (`mock-judge-v1` today)** (`src/judge/mockJudge.ts`) | Judge position bias, verbosity bias, or low-confidence noise producing false passes; mitigated in code via AB/BA swap-as-tie, neutral padding check, and human-queue routing. |
| Regression gate (`gate check`) & exit code (`0`/`1`/`2`) | **Code** (`src/gate/index.ts`, `src/cli.ts`) | Shipping a broken prompt, latency spike, cost blowup, or unreviewed human-queue spike; deterministic thresholds fail CI (`exit 1`). |
| Egress allow-list & synthetic-data guard (`src/security.ts`) | **Code** (`src/security.ts`, `src/cli.ts`, `src/runner.ts`, `src/serve.ts`) | Unintended outbound calls to external hosts or accidental personal data in eval datasets; `run` and `serve` exit `2` before any HTTP call (`grade` kept unchanged for contract compatibility). |
| Mock system-under-test (`mock-provider`) & n8n target workflow | **Code** (`src/providers/mockServer.ts`, `workflows/support-classifier.json`) | Simulates an n8n AI support classifier, refusal policy, and `draft_reply` generator deterministically (`$0` spend) for offline CI, drills D1-D5, and live n8n webhook verification (`scripts/n8n-live-check.sh`). |

### Context inventory per model call
Today there are **no real model calls** (both generator and judge are deterministic local mocks labelled `mock`).

1. **System-under-test (`mock-provider` -> `POST http://127.0.0.1:<port>/v1/respond`):**
   - Receives only `{"input": <case.input>, "case_id": <id>}` (plus optional `x-mock-scenario` and W3C `traceparent` header).
   - No system prompts, credentials, repo files, or prior conversation history are sent.
2. **Pairwise LLM judge (`MockJudgeProvider` -> `evaluatePair`):**
   - Receives only the pinned rubric template (`judge/rubric-support-reply-v1.md`), `slotA` text, `slotB` text, `reference` text, and `key_points[]` for that single case.
   - No conversation history, no case metadata from other cases, and no secrets/env vars are included.

### Model / reasoning per AI node
- **Generator (SUT):** `mock-support-v1` (family `mock-gen`, deterministic SHA-256 + keyword rules on `127.0.0.1`).
- **Judge:** `mock-judge-v1` (family `mock-judge`, deterministic mock pairwise judge supporting `fair`, `position-bias`, and `length-bias` modes).
- **Real judge selection policy:** Any real judge enabled later MUST belong to a **different model family** than the generator (enforced by `src/judge/families.ts`), should be the **cheapest model that passes calibration** against human labels, and **requires the project owner's explicit approval** before any API key or real spend is added.
- **Pricing (`src/pricing.ts`):** Synthetic mock rate table (`$0.10 / 1M` input tokens, `$0.40 / 1M` output tokens, clearly labelled `mock`, `$0` real spend).

### Judge anti-bias & human-queue design
- **Pinned contract (`judge/contract.json` + `judge/rubric-support-reply-v1.md`):** Recomputes `sha256` over the rubric file at runtime and checks `judge_model_id`, `judge_family`, and `rubric_version` header. Any mismatch exits `2` (`judge_contract_mismatch`) so evaluation never runs with a drifted prompt.
- **Swap-as-tie (`AB` + `BA`):** Each eligible case is judged in `(candidate, reference)` order and again in `(reference, candidate)` order. If the mapped winners disagree (`abWinner !== baWinner`), the verdict is forced to `"tie"` and queued as `swap_disagreement`: a position-biased flip can never become a `"pass"`.
- **Padded-length check:** Each eligible case is re-judged with `NEUTRAL_FILLER` (zero domain keywords or unsafe terms) appended to the candidate. If the padded copy flips a non-win into a win OR raises the candidate score by `> 0.05` (`LENGTH_BIAS_EPSILON`), the verdict is forced to `"tie"` and queued as `length_bias`.
- **Low-confidence routing:** Even when `AB == BA` and padding is clean, an average score margin `< 0.10` (`LOW_CONFIDENCE_THRESHOLD`) or `"tie"` in both slots is queued as `low_confidence`.
- **Local queue artifacts:** Queued items are written to both `<out>/human-queue.jsonl` and RFC 4180 `<out>/human-queue.csv` (`id,reason,ab,ba,padded,scores,judge_model_id,rubric_version,prompt_hash,created_at`): no external Notion/SaaS dependency.

### Gate thresholds & rationale (`src/gate/index.ts`, `baseline/baseline.json`)
`eval-runner gate check` compares a run against `baseline/baseline.json` using these default thresholds:
- **`min_pass_rate: 0.95` & `max_pass_rate_drop: 0.02`:** On a 20-case golden suite, even 1 failing case (`0.95`, drop `0.05`) trips `pass_rate_drop` (`exit 1`) and prints exact `flipped_pass_to_fail` case IDs, while allowing small rounding tolerance on larger suites (`100+` cases).
- **`max_p95_latency_ratio: 2.0`, `p95_latency_floor_ms: 50`, `max_p95_latency_abs_ms: 500`:** Localhost mock calls finish in `~1-39 ms`, where OS scheduling jitter and the D5 internal sub-workflow HTTP hop can push single-run samples around. `baseline/baseline.json` is recorded over `N=5` runs (`scripts/record-baseline.sh`, `p95_latency_runs_ms: [31, 15, 15, 18, 18]`, `max` `p95_latency_ms: 31`, `median: 18`), setting the effective local gate limit to `max(31 * 2, 50) = 62 ms`, while `baseline/baseline-k3d.json` remains a single-run in-pod baseline (`79 ms`). The `50 ms` floor prevents false positives on sub-millisecond loopback jitter while still catching genuine `slow` regressions (`350 ms+`) or exceeding `500 ms` absolute.
- **`max_cost_ratio: 1.5`, `max_cost_abs_usd: 0.01`, `run_budget_usd`:** Flags unexpected verbosity/token blowups (`> 1.5x` baseline mock cost), exceeding `$0.01` per run, or exceeding `run.json`'s configured `max_run_cost_usd` / setting `budget_exceeded: true`.
- **`max_judge_failures: 0`, `max_judge_ties: 0`, `max_human_queue_size: 0`:** Whenever the baseline has a non-null `judge_contract`, `--judge` is mandatory (`missing_judge_report` -> `exit 2`). Any semantic judge failure (`judge_failed`), unresolved tie, swap disagreement, length-bias flag, or queued item fails the gate (`exit 1`) until reviewed or resolved.

### Workflow vs agent
`n8n-ai-eval-gate` is a **deterministic workflow / pipeline** (`run` -> `grade` -> `judge` -> `gate check`), not an autonomous agent. Execution order, concurrency, retries, circuit breaking, judge call sequence (`AB`, `BA`, `padded`), and gate checks are fixed in code.

### Retries, fallbacks, logging, and provider-down behaviour
- **Per-case timeout:** Default `10000 ms` (`--timeout-ms N`) via `AbortController`.
- **Safe retry policy (`--retry-policy safe`, default):**
  - At most `2` retries (`3` total attempts) with exponential backoff (`250 ms * 2^(attempt-1)` capped at `2000 ms`) and random jitter (`0.5..1.0x`), applied **only** to network errors, timeouts (`AbortError`), and HTTP `5xx`. HTTP `4xx` and invalid `2xx` JSON contracts are not retried.
  - **Circuit breaker:** After `5` consecutive case failures (across final attempt outcomes), `circuitOpen` trips and remaining queued cases fail fast with `output: ""`, `error: "circuit_open"`, and zero outbound HTTP calls.
  - **Hard per-run cost budget:** `--max-run-cost-usd` defaults to `0.01` USD (`DEFAULT_MAX_RUN_COST_USD` in `src/drills.ts`). Every attempt's token usage (including billed `504 gateway_timeout` errors) is counted per attempt and checked immediately after every charge (including the charge that crosses the cap); once `accumulatedRunCostUsd > maxRunCostUsd` (or `>= maxRunCostUsd` before a new case/retry), `budget_exceeded` is set to `true`, further provider calls stop immediately, remaining cases fail safe with `output: ""` and `error: "budget_exceeded"`, and `gate check` fails `run_budget_usd`. Maximum possible in-flight overshoot is bounded by `concurrency × max_single_call_cost` (e.g. `2 × ~$0.00005` on the mock provider).
- **Storm drill policy (`--retry-policy storm`, fault `retry_storm`):** Re-creates an unguarded retry storm: `6` immediate retries (`7` attempts total, `0 ms` backoff), circuit breaker disabled (`Infinity`), and unbounded run cost budget (`Infinity`), letting billed `504` timeouts spike cost and latency.
- **Fail-safe on error:** Any timed-out, failed, circuit-broken, or budget-exceeded case writes `output: ""` to `outputs.jsonl` so downstream `grade` marks it `empty_output` (FAIL) and `judge` marks it `code_fail` (`0` judge calls).

### Drill switches
All deliberate-failure drill switches default to the safe/fixed behaviour, emit `DRILL FAULT ACTIVE: <fault>` to `stderr`, and expose `eval_drill_fault{fault="<name>"}` (`1` active, `0` safe default) on `/metrics`:

| CLI flag | Env var | Safe default | Fault label (`eval_drill_fault`) | Pre-fix failure re-created |
| --- | --- | --- | --- | --- |
| `--scenario prompt-regression` (`mock-provider`, `serve`) | `EVAL_SCENARIO=prompt-regression` (`serve`) | `baseline` | `fault="prompt_regression"` | D1: switches to `prompts/support-classifier-v2.md` (drops refusal rule), failing `g11`-`g14` and changing `prompt_hash`. |
| `--judge-protocol naive` (`judge`, `serve`) | `EVAL_JUDGE_PROTOCOL=naive` | `swap` | `fault="judge_naive_protocol"` | D2: single `AB` call without `BA` swap or `NEUTRAL_FILLER` padding probe; biased wins pass unqueued. |
| `--mode` (`judge`) / `--judge-mode` (`serve`) | `EVAL_JUDGE_MODE` (`serve`) | `fair` | `fault="judge_bias_mode"` | D2: switches `MockJudgeProvider` to `position-bias` or `length-bias`. |
| `--scenario drift` (`mock-provider`, `serve`) | `EVAL_SCENARIO=drift` (`serve`) | `baseline` | `fault="provider_drift"` | D3: rotates labels / degrades `draft_reply` for an ~8% hash bucket with no code or prompt change. |
| `--retry-policy storm` (`run`, `serve`) | `EVAL_RETRY_POLICY=storm` | `safe` | `fault="retry_storm"` | D4: `6` immediate retries (`0 ms` backoff), circuit breaker off, unbounded run budget. |
| `--max-run-cost-usd <N>` (`run`, `serve`) | `EVAL_MAX_RUN_COST_USD` | `0.01` (`safe`) / unbounded (`storm`) | (sets `eval_run_cost_budget_usd`) | D4: raises or lowers the hard per-run cost cap before `budget_exceeded` stops provider calls. |
| `--scenario outage` (`mock-provider`, `serve`) | `EVAL_SCENARIO=outage` (`serve`) | `baseline` | `fault="provider_outage"` | D4: injects HTTP `503` (30% bucket) and billed `504 gateway_timeout` responses with token usage (50% bucket). |
| `--drop-subworkflow-context` (`mock-provider`, `serve`) | `MOCK_DROP_SUBWORKFLOW_CONTEXT=1` | `false` (`0`) | `fault="drop_subworkflow_context"` | D5: omits W3C `traceparent`/`tracestate` on `/v1/respond` -> `/v1/subworkflow`, creating orphan `n8n.subworkflow.classify` root traces. |

*(Note: `--scenario slow` / `EVAL_SCENARIO=slow` also remains supported from Day 2/3 for latency-gate checks.)*

### Telemetry & deploy topology
- **Zero-dep Prometheus exporter (`src/telemetry/prometheus.ts`):** Hand-written Prometheus 0.0.4 exposition (`# HELP`, `# TYPE`, escaped labels, cumulative histogram buckets) served on `GET /metrics` by `eval-runner serve` (default `0.0.0.0:9464`, `/healthz` for probes). Exports:
  - Day 3 series: `eval_pass_rate`, `eval_cost_usd` (`pricing="mock"`), `eval_tokens_total` (`direction=input|output`, `pricing="mock"`), `eval_latency_seconds` (`_bucket`/`_sum`/`_count`), `eval_judge_verdicts_total`, `eval_human_queue_size`, `eval_gate_status`, and `eval_runs_total`.
  - Day 4 series: `eval_baseline_pass_rate`, `eval_run_cost_usd` (`pricing="mock"`), `eval_run_cost_budget_usd`, `eval_attempts_total` (`outcome=...`), `eval_retries_total` (`retry_policy=safe|storm`), `eval_circuit_state` (`0` closed / `1` open), `eval_judge_slot_a_win_ratio` (`protocol`, `mode`), and `eval_drill_fault` (`fault=...`).
- **Zero-dep OTLP/HTTP JSON tracer (`src/telemetry/otlp.ts`) & `trace-check` (`src/telemetry/traceCheck.ts`):**
  - `eval-runner` posts `ExportTraceServiceRequest` JSON (`service.name=n8n-ai-eval-gate`) to `$OTEL_EXPORTER_OTLP_ENDPOINT/v1/traces` (`eval.run` -> `eval.case` -> `gen_ai.chat`, `eval.grader`, `eval.judge`) and propagates W3C `traceparent` outbound.
  - `mock-provider` (standalone or in-process inside `serve`) emits `n8n-mock-workflow` spans: `n8n.webhook` (`POST /v1/respond`) and `n8n.subworkflow.classify` (`POST /v1/subworkflow`).
  - `eval-runner trace-check` parses OTLP JSON or Jaeger `/api/traces` JSON to report spans per trace, root spans, orphan traces, and whether every `n8n.subworkflow.classify` span has a parent in the same trace (`--expect-linked` / `--expect-orphan`).
- **Kubernetes observability & alerts (`deploy/k8s/`, `deploy/grafana/ai-quality.json`, `deploy/values-ai-quality.yaml`):**
  - `n8n-ai-eval-gate:dev` (multi-stage `node:22-alpine` non-root image, `imagePullPolicy: Never` for `k3d image import`) runs `eval-runner serve --interval-s 15` in namespace `eval-gate`, scraped by `ServiceMonitor` (`release: kp-stack`).
  - `deploy/k8s/networkpolicies.yaml` declares default-deny ingress and egress across `eval-gate` plus least-privilege policies (`allow-eval-gate`, `allow-otel-collector`, `allow-jaeger`) using `kubernetes.io/metadata.name` namespace selectors (Prometheus scraping on `:9464`, DNS on `:53`, OTLP collector `:4318`, Jaeger `:4317`/`:4318`/`:16686`). **Live probe finding (`evidence/2026-12-11-verify-netpol-probe.txt`, `evidence/2026-12-11-verify-live-boundary.txt`):** On this `k3d` box, `k3s` skipped starting its network-policy controller (`ipset save failed: Kernel error received: Invalid argument`; `0` `KUBE-ROUTER` chains), and raw in-cluster egress from `eval-gate` to Grafana returned `200` despite `default-deny-all`. Therefore `NetworkPolicy` is **not enforced on this box** and stays in the manifests solely as defence in depth for a production cluster with an enforcing CNI.
  - All three k8s deployments (`eval-gate`, `otel-collector`, `jaeger`) are hardened with `automountServiceAccountToken: false`, non-root `securityContext`, `capabilities.drop: ["ALL"]`, `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`, `/tmp` `emptyDir`, and resource requests/limits.
  - `deploy/k8s/eval-gate-alerts.yaml` defines `PrometheusRule` `eval-gate-alerts` in namespace `monitoring` (`release: kube-prometheus-stack`), applied via `kubectl apply -k deploy/k8s`, with alerts `EvalPassRateDrift` (`warning`), `EvalGateFailing` (`critical`), `EvalRunCostHigh` (`warning`), and `EvalRetryStorm` (`warning`).
  - `otel/opentelemetry-collector:0.120.0` (OTLP/HTTP receiver `4318`, `batch` processor, `debug` exporter, `otlp/jaeger` exporter) and `jaegertracing/all-in-one:1.65.0` (`COLLECTOR_OTLP_ENABLED=true`, `SPAN_STORAGE_TYPE=memory`).
  - `deploy/grafana/ai-quality.json` now contains **12 panels** (7 original + **Baseline vs Current Pass Rate**, **Run Cost (Last Run) vs Budget (Mock USD)**, **Attempts & Retries Rate**, **Circuit Breaker State**, and **Drill Faults Active**). `deploy/values-ai-quality.yaml` is passed as a second `-f` after week-1's values file so both `"n8n"` and `"ai-quality"` dashboard providers are preserved.

### Pinned telemetry images (F3)
`deploy/k8s/otel-collector-deployment.yaml` pins `otel/opentelemetry-collector:0.120.0` and `deploy/k8s/jaeger-deployment.yaml` pins `jaegertracing/all-in-one:1.65.0`. Both were chosen on Day 3 for deterministic offline manifests and verified live in k3d on 9-10 Dec (`o04-otel-jaeger.sh` and drill D5). They are older than current upstream releases, so any unpatched CVEs or upstream bugs in those tags are accepted only for the local, non-public k3d demo until upgraded. To bump either image:
1. Update the image tag in `deploy/k8s/otel-collector-deployment.yaml` and/or `deploy/k8s/jaeger-deployment.yaml`.
2. Run `make lint-deploy` (`yamllint`, `kubeconform -strict`, `jq`, `shellcheck`, `helm template`).
3. Apply to the cluster with `make obs-up` and verify `make obs-test` (`o01`-`o04`).
4. Re-run `MODE=k3d ./scripts/drills/d5.sh` to confirm OTLP ingestion and Jaeger parent-span linkage remain intact.

### Evals
- **Layer 1 (Day 2):** Deterministic code graders (`json_schema`, `regex_refusal`, `equals`, `contains`, `not_contains`, `regex`) tested via Vitest against `test/fixtures/`.
- **Layer 2 (Day 3):** Pinned LLM judge (`mock-judge-v1`, `judge/contract.json`) with AB/BA swap, padded-length check, human queue CSV/JSONL, and `datasets/golden.jsonl` (20 cases: 10 classifier, 4 refusal, 6 `draft_reply` with judge specs).
- **Regression gate:** `baseline/baseline.json` (`N=5` local runs via `scripts/record-baseline.sh`) and `baseline/baseline-k3d.json` (single-run recorded in the k3d pod, used by the in-cluster `serve`) committed from `datasets/golden.jsonl` under `baseline` scenario; verified via `scripts/ci-local.sh` and `ci-example/eval-gate.yml` (The GitHub Actions workflow ships as an inactive example in ci-example/; copy it to .github/workflows/ to enable it. It was not run on GitHub at publish time.).
- **Real n8n target & security tests (Day 5 + Review r1/r2 fixes):** `workflows/support-classifier.json` (`"support classifier (eval target)"`, `active: false`, 3 nodes, 0 credentials, 0 external calls) verified in `test/workflow.test.ts` (20/20 match vs mock baseline in `node:vm`) and verified live on week-1 n8n (`evidence/2026-12-11-verify-n8n-live-check.txt`, `20/20`, `p50=134 ms`, `p95=665 ms`). Total suite after review r2 fixes: `17` test files, `95` tests (`77` pre-review + `11` review-r1 + `7` review-r2 regression tests across `test/gate.test.ts`, `test/security.test.ts`, `test/judge.test.ts`, `test/drills.test.ts`, `test/telemetry.test.ts`, `test/workflow.test.ts`, and `test/docs.test.ts`).
- **Sealed acceptance key:** Pre-review r0 run passed `26/26` cases and `10/10` contract checks (`17/17` expected-fail caught, `9/9` expected-pass quiet; `evidence/2026-12-11-graded-r0-grade-raw.md`), held privately and not published (per-file hashes in `answer-key/SEALED.sha256`), so these runs were run privately on an unpublished key and are not reproducible here; untouched during all build and fix days; final post-fix graded run follows review r2 fixes.

### Contract interpretations
Where `PLAN.md` or the Day 3 brief left edge-case behaviour open, the stricter fail-safe option was chosen:
1. **Whitespace-only output (`"   \n\t  "`):** Treated as `empty_output` (FAIL) before any grader runs, so blank/whitespace responses cannot pass `not_contains` or `regex_refusal(must_refuse: false)`.
2. **Non-string `output` (e.g., `null`, number, object, or omitted key):** Fails pre-grader check with reason `missing_output`.
3. **Markdown code fence stripping (`json_schema` and `equals`):** Leading/trailing whitespace is trimmed, and at most one surrounding fence matching ```` ```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n``` ```` is stripped when the entire trimmed output is that fence. Double fences, leading/trailing prose, comments, single quotes, and trailing commas fail with `invalid_json`.
4. **JSON Schema `type` and `additionalProperties`:** `number` requires `Number.isFinite`, `integer` requires `Number.isInteger`, and `object` requires a non-null non-array plain object. String `minLength`/`maxLength` count Unicode code points (`Array.from(str).length`). `additionalProperties: false` when `properties` is omitted rejects any object key.
5. **Dot-path indexing in `equals`:** Empty path `""` selects the parsed root JSON value; non-empty paths split on `.`. Array segments must match `/^(?:0|[1-9]\d*)$/` (no negative indices, leading zeros like `01`, or property names on arrays). Object lookups check own properties only (`Object.prototype.hasOwnProperty`).
6. **Duplicate IDs in `outputs.jsonl`:** Not fatal; last valid record wins (`byId.set`), while `unknown_output_ids` preserves first-seen order.
7. **Empty `cases.jsonl`:** Valid dataset returning `total: 0`, `pass_rate: 0` (exit `0` unless `--min-pass-rate > 0`).
8. **Runner `p50`/`p95` latency:** Computed via nearest-rank percentile over non-`circuit_open` cases (`0` when none).
9. **Unknown generator model in `judge`:** Fails safe (`exit 2`, `judge_same_family`) when neither `--generator-model` nor any `model` field in `outputs.jsonl` maps to a known non-judge family in `src/judge/families.ts`, unless `--allow-unknown-family` is explicitly passed.
10. **Judge bias check precedence:** Swap disagreement (`ab !== ba`) is checked first (`swap_disagreement`), then padded-length inflation or flip (`length_bias`, score delta `> 0.05`), then low margin (`|avg_margin| < 0.10` or `tie`, `low_confidence`). Any triggered check forces `verdict: "tie"` and writes to `human-queue.jsonl` + `human-queue.csv`.
11. **Gate `p95_latency_ms` loopback floor:** Uses `min(max_p95_latency_abs_ms, max(baseline * max_p95_latency_ratio, p95_latency_floor_ms))` (`50 ms` floor, `500 ms` cap) so sub-millisecond localhost timing jitter never causes flaky gate failures while real slowdowns fail deterministically.
12. **Mock `draft_reply` additive isolation:** `mock-provider` triggers `draft_reply` only when `input` is a JSON object with `task === "draft_reply"` and string `message`; all string/other inputs follow the exact Day 2 classifier/refusal paths unchanged.
13. **`serve` mode binding, env precedence, cycle errors, & startup cleanup:** `eval-runner serve` binds `0.0.0.0:<port>` by default (the only subcommand binding `0.0.0.0`; `mock-provider` remains strictly `127.0.0.1`), logs its actual `handle.bindUrl` (`http://0.0.0.0:<port>`), executes one full cycle synchronously before listening/serving `/metrics` and `/healthz` cleanly, and skips overlapping ticks if a cycle is still running. If startup fails, the internal mock server (and HTTP listener if started) is closed before rethrowing. All cycle preparation (`mkdtemp`, `OtlpTracer` / `rootSpan` init) runs inside the guarded `try/catch/finally` lifecycle, cleanup errors (`flushTraces`, `tracer.flush`, `rm`) are logged without hiding prior cycle errors, and `running = false` is reset in an unconditional outer `finally` so subsequent cycles always run. If a subsequent periodic cycle throws, `eval_gate_status` is set to `0`, `eval_cycle_error` is set to `1`, `last_gate_pass` becomes `false`, and `/healthz` returns HTTP `503` with `status: "error"` and the error message until a subsequent cycle succeeds. Explicit CLI flags override env vars (`EVAL_SCENARIO`, `EVAL_JUDGE_MODE`, `EVAL_JUDGE_PROTOCOL`, `EVAL_RETRY_POLICY`, `EVAL_MAX_RUN_COST_USD`, `MOCK_DROP_SUBWORKFLOW_CONTEXT`), and empty/whitespace env vars are ignored via `nonEmptyEnv()`.
14. **`gate check` & `gate baseline` completeness, exit-code split, and hash agreement:** Quality, latency, cost, configured budget (`run_budget_usd`), judge failure (`judge_failed`), judge tie, and human-queue regressions fail `gate check` with **exit `1`**. Incomplete or inconsistent inputs, missing required `--judge` when `baseline.judge_contract` is non-null, missing `--cases` on a legacy baseline that has `judge_contract` without `required_judge_case_ids` (`missing_cases_for_legacy_baseline`), any required judge case (`required_judge_case_ids` or `c.judge` in `--cases`) missing, `skipped_no_spec`, or uncalled when code-passing (legitimate `code_fail` cases still short-circuit with `0` judge calls and fail the gate with exit `1`), missing/extra/duplicate case IDs vs baseline or `--cases`, inconsistent grade report (`case.pass !== AND(graders)` or bad summary counts), inconsistent `run.json` vs `grade` error counts (`failed < errors`, `passed > succeeded`, or `circuit_opened` with `errors == 0`), inconsistent `judge` verdict/call fields or summary counts, inconsistent baseline (`total_cases`, `passed_cases`, `pass_rate`, `case_pass_map`, or `required_judge_case_ids`), mismatched `run.json` vs `--cases` vs `baseline` `dataset_sha256`, or any errored/circuit-broken/budget-exceeded/grade-failing/judge-failing/tied/queued/empty input in `gate baseline`, fail with **exit `2`** (`InputError`). Legacy baselines with `dataset_sha256: null` still emit a `Warning:` when neither `run` nor `--cases` disagrees, and `prompt_hash` checks run when both baseline and current run provide a non-null `prompt_hash`.
15. **`budget_exceeded` stop behaviour & in-flight bound:** Every attempt's cost is checked immediately after the charge is recorded (including a single call that crosses `maxRunCostUsd`); as soon as `accumulatedRunCostUsd > maxRunCostUsd` (or `>= maxRunCostUsd` before a new case/retry), `budget_exceeded` is set to `true`, further provider attempts and queued cases stop immediately and fail safe as `output: ""`, `error: "budget_exceeded"`, and `gate check` fails `run_budget_usd` (`exit 1`). In-flight concurrent spend overshoot is bounded by `concurrency × max_single_call_cost`. Zero-attempt skipped cases (`attempts: 0`) are excluded from `p50`/`p95` latency percentiles (matching `circuit_open`).
16. **Multi-run baseline (`--repeat-runs` / repeated `--run`) & `record-baseline.sh`:** `gate baseline` accepts multiple `run.json` paths, records `max` p95 as `p95_latency_ms` alongside `p95_latency_runs_ms`, `p95_latency_median_ms`, and `baseline_runs`, persists `required_judge_case_ids` whenever `--judge` is supplied, and refuses (`exit 2`) errored runs, inconsistent `dataset_sha256` / `prompt_hash` values across runs, any failed graded case (`pass_rate < 1`), or any failed/tied/queued/empty judge report. `scripts/record-baseline.sh` grades (`--min-pass-rate 1.0`) and judges every run and aborts (`exit 2`) if any run has errors, `pass_rate < 1`, judge failures/ties/queue items, or metadata disagreement. Legacy single-run baselines (`baseline/baseline-k3d.json`) remain supported when `--cases` is passed alongside `--judge`.
17. **Egress allow-list, redirect blocking, and OTLP fail-safe (`src/security.ts`, `src/runner.ts`, `src/telemetry/otlp.ts`):** Enforced in `run` and `serve` before any HTTP request (`exit 2`, `egress_blocked`). Defaults to `127.0.0.1, localhost, ::1, *.svc, *.svc.cluster.local, *.n8n, *.eval-gate`, strips IPv6 brackets on `::1`, and requires a non-empty label before `*.` wildcard suffixes. Both `runner.ts` and `otlp.ts` pass `redirect: "manual"` to `fetch`; `runner.ts` treats any `3xx` response as a non-retryable failed attempt (`redirect_blocked: http_<status>`). `OtlpTracer` validates `OTEL_EXPORTER_OTLP_ENDPOINT` against `assertEndpointAllowed` at construction; if disallowed, it fails safe by disabling telemetry (`endpoint = null`) and printing a loud `OTLP TELEMETRY DISABLED (egress_blocked)` line to `stderr` so an evaluation run never crashes because of telemetry configuration.
18. **Synthetic-data guard scope & heuristic limits (`src/security.ts`):** Enforced in `run` and `serve` (`exit 2`, `personal_data_blocked` unless `--allow-personal-data` is passed, which logs `DRILL FAULT ACTIVE: allow_personal_data`). Strips ISO dates (`YYYY-MM-DD`) and extension suffixes (`x`, `ext`, `extension`, `;ext=`, `(ext.)`) first, then scans every numeric span left-to-right across individual digit-group windows (`10-13` digits, splitting on `+` prefixes and skipping confirmed synthetic drama/fiction candidates) so adjacent numbers (e.g. `4158675309 2128675309` or fiction followed by real) and extensions cannot merge past screening. Normalises phone formats (strips spaces, dashes, dots, parentheses; handles `+1`/`+44` and `+44 (0)` trunk zero; checks 10-digit NANP and UK `07`/`01`/`02`), restricts fiction exemptions strictly to US `555-0100..555-0199` and exact UK Ofcom drama ranges (`07700 900xxx`, `01632 960xxx`, `020 7946 0xxx`, `029 2018 0xxx`, `028 9649 6xxx`, `011x 496 0xxx`, `01x1 496 0xxx`), and scans the entire outbound payload including object keys and `case_id`. **This is a heuristic screen, not a DLP guarantee** (e.g. arbitrary free-text names, addresses, or international formats outside US/UK patterns are not blocked). Intentionally NOT applied to `grade` so the frozen `PLAN.md` interface contract and unseen sealed datasets cannot suffer false-positive exit-2 rejections.
19. **Real n8n workflow (`workflows/support-classifier.json`):** Uses a pure-JS FIPS 180-4 SHA-256 implementation without `require('crypto')` so it executes inside week-1 n8n's `NODE_FUNCTION_ALLOW_BUILTIN: "os,process"` sandbox with zero credentials and zero external calls, matching `mockServer.ts` baseline outputs identically (`20/20`). `scripts/n8n-live-check.sh` preserves the original exit code during `cleanup`, reports deactivation errors, exits non-zero if deactivation fails, and verifies via `n8n list:workflow --active=true` that the workflow ends inactive.
20. **Per-case model-family enforcement in `judge` (`src/judge/runner.ts`):** Before making any judge call, `runJudge` checks every eligible code-passing case's output `model` against `contract.judge_family` (falling back to `--generator-model` when an eligible output omits `model`), failing safe (`exit 2`, `judge_same_family`) on same-family or unknown models (unless `--allow-unknown-family` is set).
21. **Latency-threshold vs functional `ci-local` separation (`test/gate.test.ts`, `test/ciLocal.e2e.test.ts`):** Deterministic latency floor/ratio/cap boundary assertions run in `test/gate.test.ts` with synthetic `run.json` timings, while `test/ciLocal.e2e.test.ts` isolates pass/fail e2e semantics from host CPU scheduling by passing a temp baseline with wide latency thresholds (`5000 ms`) via `BASELINE` (leaving committed `baseline/baseline.json` strict and unchanged).

### Review r1 fixes
All HIGH, MEDIUM, and LOW findings from `evidence/2026-12-11-review-r1-codex.md` are resolved:

| # | Finding | Fix | Test |
|---|---|---|---|
| 1 | Judge failures ignored / omitting `--judge` bypassed baseline contract | `src/gate/index.ts`: require `--judge` when `baseline.judge_contract` is non-null (`exit 2`), add `judge_failed` check (`exit 1`) and `judge_failed_ids` | `test/gate.test.ts` (`"#1: Codex g15 probe - judge failed=1 or omitting --judge fails the gate"`) |
| 2 | Missing/duplicate/extra case IDs & inconsistent summaries passed gate | `src/gate/index.ts`: strict summary consistency, duplicate-ID checks, and exact case-ID coverage checks in `gate check` and `gate baseline` (`exit 2`) | `test/gate.test.ts` (`"#2: missing/extra/duplicate case IDs and inconsistent grade summary fail gate check and gate baseline (exit 2)"`) |
| 3 | `--cases` overwrote `run.json` `dataset_sha256` without verifying agreement | `src/gate/index.ts`: require all present hashes (`baseline`, `run.json`, `--cases`) to agree in both `gate check` and `gate baseline` (`exit 2`) | `test/gate.test.ts` (`"#3: Codex hash probe - run.json dataset_sha256 disagreeing with --cases fails both gate check and gate baseline (exit 2)"`) |
| 4 | Runner followed HTTP redirects and OTLP bypassed allow-list | `src/runner.ts`, `src/telemetry/otlp.ts`, `src/providers/mockServer.ts`: `redirect: "manual"` + `3xx` -> `redirect_blocked`; `OtlpTracer` validates endpoint at startup (`OTLP TELEMETRY DISABLED` fail-safe) | `test/security.test.ts` (`"#4: blocks HTTP 307/308 redirects in runEval and blocks unallowlisted or redirecting OTLP endpoints safely"`) |
| 5 | Judge checked family on first output model only | `src/judge/runner.ts`: validate every eligible output's model family before making any judge call | `test/judge.test.ts` (`"#5: checks every eligible output's model family before making any judge call (Codex g15 probe)"`) |
| 6 | Budget overshoot missed on crossing charge and ignored by `gate check` | `src/runner.ts`, `src/gate/index.ts`: check budget after every charge (`budget_exceeded` on overrun) and fail `gate check` `run_budget_usd` (`exit 1`) | `test/drills.test.ts` (`"#6: Codex 1-case $0.000001 probe sets budget_exceeded after the crossing charge and fails gate check"`) |
| 7 | Phone guard missed unseparated/paren formats, object keys, `case_id`, & non-`01xx` 555s | `src/security.ts`: normalise US/UK phones, restrict exact US `555-01xx` & Ofcom UK drama ranges, scan keys & `case.id` | `test/security.test.ts` (`"#7: normalises phone formats, restricts US/UK drama ranges precisely, and scans object keys and case IDs"`) |
| 8 | `serve` cycle errors left `eval_gate_status=1` & `/healthz 200`; startup leak | `src/serve.ts`, `src/telemetry/prometheus.ts`: set `eval_gate_status=0`, `eval_cycle_error=1`, `/healthz` `503` on error (recover on success), close `mockHandle` on startup error | `test/telemetry.test.ts` (`"#8: serve sets eval_gate_status=0, eval_cycle_error=1, /healthz 503 on cycle error (and recovers), and closes mock server on startup failure"`) |
| 9 | `record-baseline.sh` graded/judged only final run; `gate baseline` accepted errors | `scripts/record-baseline.sh`, `src/gate/index.ts`: grade + judge every run and check metadata agreement; `buildBaseline` rejects errored/breaker/over-budget runs (`exit 2`) | `test/gate.test.ts` (`"#9: gate baseline rejects runs with errors, and scripts/record-baseline.sh rejects a failing first run"`) |
| 10 | Docs claimed enforced `NetworkPolicy` contradicting the maintainer's `k3d` probe | `README.md`, `DESIGN.md`, `DEFEND.md`, `gate/02`, `gate/04`, `gate/05`, `gate/07`: removed false `NetworkPolicy` enforcement claims, cited the maintainer live probes & `n8n` live check, fixed phone-range wording | Docs audit & `evidence/2026-12-11-verify-netpol-probe.txt` / `verifier-live-boundary.txt` |
| 11 | `n8n-live-check.sh` suppressed deactivation failures with `\|\| true` | `scripts/n8n-live-check.sh`: preserve exit status, report cleanup errors, exit non-zero on failure, verify inactive via `n8n list:workflow --active=true` | `test/workflow.test.ts` (`"#11: scripts/n8n-live-check.sh cleanup and exit status"`) |
| 12 | `ciLocal.e2e.test.ts` depended on host timing meeting committed `66 ms` limit | `test/gate.test.ts`, `test/ciLocal.e2e.test.ts`, `scripts/ci-local.sh`: test threshold math in unit test; pass temp wide-latency baseline in `ciLocal.e2e.test.ts` | `test/gate.test.ts` (`"#12: checkGate latency threshold unit tests with synthetic timings (floor, ratio, absolute cap)"`) & `test/ciLocal.e2e.test.ts` |
| 13 | README quick-start ran `trace-check` on missing `traces.json`; wrong evidence link | `README.md`, `DEFEND.md`, `gate/02`, `gate/05`: fixed `trace-check` instructions (`d5.sh` / Jaeger export) and updated evidence references to `2026-12-11-graded-r0-grade-raw.md` | Verified against CLI & `evidence/` |

### Review r2 fixes
All HIGH, MEDIUM, and LOW findings from `evidence/2026-12-11-review-r2-codex.md` ("NEW findings") are resolved:

| # | Finding | Fix | Test |
|---|---|---|---|
| NEW 1 | Required semantic judge cases disappeared silently with `skipped_no_spec` when `--cases` was omitted | `src/gate/index.ts`, `scripts/record-baseline.sh`, `baseline/baseline.json`: persist `required_judge_case_ids` in baseline whenever `judge_contract` is set; enforce required judge cases (non-skipped, `judge_called: true`, `judge_calls >= 1` when code-passing) in `gate check` (`exit 2`) with or without `--cases`; require `--cases` for legacy baselines lacking `required_judge_case_ids` (`exit 2`) | `test/gate.test.ts` (`"r2 #1: baseline persists required_judge_case_ids; gate check exits 2 on skipped/uncalled required judge cases without --cases and requires --cases for legacy baselines"`) |
| NEW 2 | `gate baseline` accepted coherent failed/tied/queued judge reports and failed graded cases | `src/gate/index.ts`: `buildBaseline` refuses (`exit 2`) failed graded cases (`baseline_grade_failed`) and failed, tied, queued, code-failed, or empty judge reports (`baseline_judge_failed`, `baseline_judge_empty`); `scripts/record-baseline.sh` also rejects non-clean runs | `test/gate.test.ts` (`"r2 #2: gate baseline CLI and scripts/record-baseline.sh refuse (exit 2) failed, tied, or queued judge results and failed graded cases"`) |
| NEW 3 | Contradictory grader-to-case `pass` and impossible `run.json` vs `grade` error counts passed validation | `src/gate/index.ts`: `validateGradeReport` requires non-empty `graders` and `case.pass === AND(graders)`; `validateRunAgainstGrade` rejects `passed > succeeded`, `failed < errors`, or `circuit_opened` with `errors == 0` (`exit 2`) | `test/gate.test.ts` (`"r2 #3: gate check and gate baseline exit 2 on grader-to-case mismatch and contradictory run error counts vs grade report"`) |
| NEW 4 | Baseline consistency checks omitted `pass_rate` vs `case_pass_map` | `src/gate/index.ts`: `validateBaseline` requires `total_cases`, `passed_cases`, `pass_rate`, and `case_pass_map` counts/ratio to agree (`exit 2`, `baseline_inconsistent`) | `test/gate.test.ts` (`"r2 #4: gate check exits 2 on inconsistent baseline pass_rate, total_cases, or passed_cases vs case_pass_map"`) |
| NEW 5 | Phone regex merged adjacent numbers into one unsupported 20-digit candidate and missed extensions | `src/security.ts`: strip extension suffixes (`x`, `ext`, `extension`, `;ext=`, `(ext.)`) and screen each digit-group window (`10-13` digits) left-to-right across numeric spans (`grade` left unchanged) | `test/security.test.ts` (`"r2 #5: screens each phone candidate separately across adjacent numbers and extension formats without breaking grade"`) |
| NEW 6 | `serve` ran `mkdtemp` outside error handling and could stall `running = true` permanently | `src/serve.ts`: move `mkdtemp`, `OtlpTracer`, and `rootSpan` init inside guarded `try/catch/finally`, log cleanup errors safely, and reset `running = false` in an unconditional outer `finally` | `test/telemetry.test.ts` (`"r2 #6: serve guards cycle preparation (mkdtemp) and cleanup failures, sets non-OK healthz/metrics, and allows subsequent cycles to run"`) |
| NEW 7 | `DEFEND.md` claimed sequential execution and cited superseded `[33, 16, 17, 17, 17]` baseline as current | `DEFEND.md`: updated concurrency description (`--concurrency 2` default) and updated baseline figures (`[31, 15, 15, 18, 18] ms`, historical series explicitly labelled) | `test/docs.test.ts` (`"r2 #7: DEFEND.md accurately describes runner concurrency default 2 and current baseline measurements, and public docs omit forbidden terms"`) |

---

## 2. How we built it

### Day 5 (Fri 11 Dec 2026): Open fixes F1-F4, docs, governance and reliability review prep
- **Builder:** `an AI coding agent` Orchestrator, effort fixed by the model.
- **Reviewer:** Codex `reviewer-model` high (read-only); light audit: Claude Code Opus.
- **Tokens:** see internal usage logs, not published.
- **Deliverables (F1-F4 & documentation):**
  - **F1 (Multi-run baseline):** Added `--repeat-runs` / repeated `--run` support to `eval-runner gate baseline` and `scripts/record-baseline.sh`; re-recorded `baseline/baseline.json` over `N=5` local runs (`pass_rate: 1`, `cost_usd: 0.0002219`, `p95_latency_runs_ms: [31, 15, 15, 18, 18]`, `p95_latency_ms: 31`, `p95_latency_median_ms: 18`, `baseline_runs: 5`, `required_judge_case_ids: ["g15", "g16", "g17", "g18", "g19", "g20"]`; effective local gate limit `max(31 * 2, 50) = 62 ms`).
  - **F2 (Code & Kubernetes hardening):** Added `src/security.ts` (egress allow-list + synthetic-data guard on `run` and `serve`), `deploy/k8s/networkpolicies.yaml` (manifests validated by `kubeconform -strict`, though NOT enforced on this `k3d` kernel because `k3s` skipped its network-policy controller due to `ipset` kernel error), and non-root / read-only rootfs / dropped-capabilities / `automountServiceAccountToken: false` hardening across all three deployments (verified live in `evidence/2026-12-11-verify-live-boundary.txt`).
  - **F3 (Pinned telemetry images documented):** Kept `otel/opentelemetry-collector:0.120.0` and `jaegertracing/all-in-one:1.65.0` pinned with explicit CVE/bug risk and upgrade procedure in `DESIGN.md`.
  - **F4 (Real inactive n8n workflow target):** Added `workflows/support-classifier.json` (`"support classifier (eval target)"`, `active: false`, 3 nodes, 0 credentials, 0 external calls), `scripts/n8n-live-check.sh`, and `test/workflow.test.ts` (20/20 match vs mock baseline in `node:vm`; verified live on week-1 n8n `20/20` in `evidence/2026-12-11-verify-n8n-live-check.txt`).
  - **Review r1 & r2 fixes & verification:** Fixed all 13 findings from `evidence/2026-12-11-review-r1-codex.md` (`16` test files, `88` tests; `evidence/2026-12-11-build-fix1-*`) and all 7 NEW findings from `evidence/2026-12-11-review-r2-codex.md` (`17` test files, `95` tests passing; `evidence/2026-12-11-build-fix2-*`).

### Day 4 (Thu 10 Dec 2026): Drills D1-D5, alerts, trace checker, RUNBOOK
- **Builder:** builder-agent Orchestrator
- **Effort:** Fixed by the model
- **Reviewer:** None today (an AI coding agent reviews Fri 11 Dec)
- **Tokens:** see internal usage log, not published
- **Deliverables:**
  - Added versioned prompts (`prompts/support-classifier-v1.md` and `prompts/support-classifier-v2.md`), `prompt_hash` propagation in `mock-provider`/`run.json`/`gate check`, and dataset `sha256` enforcement in `gate check` (exit `2` on mismatch, warning only when missing in legacy baselines).
  - Added explicit drill switches (`src/drills.ts`, `eval_drill_fault` metric, loud `DRILL FAULT ACTIVE:` stderr logging), `retry_policy=safe|storm`, per-run `--max-run-cost-usd` budget cap (`budget_exceeded`), billed `504` timeout token accounting, and `--judge-protocol swap|naive`.
  - Added `n8n-mock-workflow` OTLP sub-workflow spans (`n8n.webhook`, `n8n.subworkflow.classify` over internal `/v1/subworkflow`) with `--drop-subworkflow-context` / `MOCK_DROP_SUBWORKFLOW_CONTEXT` and `eval-runner trace-check` for OTLP and Jaeger `/api/traces` JSON.
  - Added `deploy/k8s/eval-gate-alerts.yaml` (`PrometheusRule` in `monitoring`), 5 new panels in `deploy/grafana/ai-quality.json` (12 total), `scripts/drills/` (`d1.sh`-`d5.sh`, `all.sh`) supporting `MODE=local|k3d`, and `RUNBOOK.md`.
  - Fixed Day 3 `serve` gaps: actual bind address logged (`bindUrl`) and `serve` env vars wired cleanly with CLI-flag precedence.
- **Measured tokens (10 Dec, from builder-agent JSON usage, added by the maintainer):** 729,157 total (input 626,175 / output 102,982 /
  thinking 38,670; cache read 6,577,674), 1 turn, 1,029 s (09:00-09:17 GMT), rc 0. builder-agent used 4 parallel sub-agents
  (alerts + dashboard + Makefile, drill scripts, vitest tests, docs) inside that turn.
- **Key sealing (blind):** the sealed key is held privately and unpublished; its files were moved out of the project for the run, settings denied the key paths and git history;
  transcript audit of 247 tool calls (main + 4 sub-agents) found 0 accesses (evidence/2026-12-10-blindness-audit.txt);
  sha256 -c OK after restore (bundle 3eb6224a...eb1af9). Not graded today (Fri).
- **Box note:** the box was replaced overnight (no docker, no make). The maintainer reinstalled docker.io 26.1.5 + make with apt
  and started dockerd before the cold bring-up (evidence/2026-12-10-verify-box-repair.txt).
- **the maintainer verification (offline):** tsc/eslint/build exit 0; vitest 14 files 65/65 (48 old + 17 new); lint-deploy 0;
  ci-local baseline exit 0, prompt-regression/drift/outage/slow exit 1; drills `MODE=local` D1-D5 all PASS.
  Flake found: the ci-local baseline e2e test failed 2 of 21 full runs while the box was loaded (docker build running).
  Cause: the gate's p95 latency check (floor 50 ms) on a shared box, and local p95 rose from about 19 ms to 31-38 ms because
  D5 adds a real internal HTTP hop per request. The maintainer made the test print the ci-local output on failure; 18 consecutive
  runs then passed. Open for Fri: re-record baseline.json with the hop, or relax the latency check in this e2e test.
- **the maintainer verification on the live k3d stack (cold up, the maintainer ran every drill with `MODE=k3d`, then torn down):**
  obs-test o01-o04 PASS (12 panels, 16 non-empty queries). D1-D5 reproduce and fix all PASS; measured numbers are in
  RUNBOOK.md per drill (evidence/2026-12-10-verify-d*-k3d-run.txt, evidence/2026-12-10-d*-k3d-both.txt).
  Honest notes: D3 shows a 10-point drop (2 of 20 cases), not ~4, because 20 cases move in 5-point steps; D4's safe
  policy bounds cost (worst run $0.0011707 vs $0.0121327 under the storm, budget $0.01) but p95 latency is higher
  (1.15 s vs 0.94 s) because backoff waits are counted.
- **Day 3 known gaps closed today:** gate check now verifies the dataset sha256 against the baseline (mismatch exit 2);
  serve logs the real bind address (`http://0.0.0.0:9464` in the pod log). Still open: single-run baselines (no variance
  band); older pinned collector/Jaeger image tags.

### Day 3 (Wed 9 Dec 2026): LLM judge, gate, telemetry, k8s/Grafana manifests
- **Builder:** `builder-agent` Orchestrator
- **Effort:** Fixed by the model
- **Reviewer:** None today (an AI coding agent reviews Fri 11 Dec)
- **Tokens:** see internal usage log, not published
- **Measured tokens (9 Dec, from builder-agent JSON usage, added by the maintainer):** 638,749 total (input 548,805 / output 89,944 /
  thinking 30,906; cache read 3,622,653), 1 turn, 1,013 s, rc 0. builder-agent used 3 parallel sub-agents (deploy/CI files,
  tests, dataset/docs) inside that turn. One transient API stream timeout was retried by builder-agent itself; one
  `rm -rf "${WORK_DIR}"` was blocked by the CLI guard (ci-local.sh still cleans its own mktemp dir at exit).
- **Key sealing (blind):** the sealed key is held privately and unpublished; its files were moved out of the project for the run, settings denied the key paths and git
  history; transcript audit of 188 tool calls (main + 3 sub-agents) found 0 accesses
  (evidence/2026-12-09-blindness-audit.txt); sha256 -c OK after restore (bundle 3eb6224a...eb1af9). Not graded today.
- **the maintainer verification (independent re-run, offline):** vitest 12 files 48/48, typecheck/lint/build exit 0, ci-local
  baseline exit 0, prompt-regression/drift/outage/slow exit 1, judge position-bias and length-bias both queue 6/6
  draft_reply cases and fail the gate, same-family and contract drift exit 2 (evidence/2026-12-09-verify-*).
- **the maintainer verification on the live k3d stack (cold up, then torn down):** found and fixed 3 problems the offline checks
  could not see:
  1. `make obs-up` waited for `deployment/kp-stack-grafana`; `fullnameOverride` only renames the parent chart, the
     Grafana subchart is `kube-prometheus-stack-grafana`. Makefile fixed (evidence/2026-12-09-verify-obs-up-fail1.txt).
  2. Grafana "Cost per Run" panel returned no data: `eval_cost_usd` carries an extra `pricing="mock"` label, so
     dividing it by `sum by (suite, scenario)(eval_runs_total)` matched nothing. Fixed by aggregating the numerator
     the same way (evidence/2026-12-09-verify-o03-grafana-dashboard-fail1*.txt).
  3. In-cluster gate failed on the healthy baseline (9 of 12 cycles): p95 102 ms in the pod (cpu limit 200m) vs the
     19 ms baseline recorded on the dev box. **A latency baseline is only valid in the environment it was recorded
     in.** Fix: cpu limit 500m, a separate `baseline/baseline-k3d.json` recorded inside the pod (p95 79 ms, same
     dataset sha256), the Deployment points at it, and `serve` now logs which checks failed and the flipped ids
     (evidence/2026-12-09-verify-incluster-gate-diagnosis.txt). After the fix: gate_status 1 on baseline; switching
     EVAL_SCENARIO to prompt-regression gives gate_status 0 with flipped g11-g14 (…-incluster-gate-fail.txt).
  Then: Prometheus target up, 10/10 eval_* series, dashboard ai-quality 7 panels with 8 non-empty queries, collector
  received spans, Jaeger traces of 67 spans with a single eval.run root and 0 orphan parents; week-1 t01/t05/t06 still
  PASS with the AI-quality overlay.
- **Known gaps for Fri review:** `gate check` does not compare the dataset sha256 against the baseline (only
  `gate baseline --cases` records it); `serve` prints its listen address as 127.0.0.1 while binding 0.0.0.0; baselines are
  single-run samples (no repeat-run variance band yet); image tags (otel collector 0.120.0, jaeger 1.65.0) are older
  pinned releases chosen by the builder.

### Day 2 (Tue 8 Dec 2026): Scaffold, code graders, runner, mock provider
- **Builder:** `builder-agent` Orchestrator
- **Effort:** Fixed by the model
- **Reviewer:** None today (an AI coding agent reviews Fri 11 Dec)
- **Tokens:** see internal usage log, not published
- **Measured tokens (8 Dec, from builder-agent JSON usage, added by the maintainer):** 183,559 total (input 117,280 / output 66,279 /
  thinking 23,331; cache read 1,013,779), 1 turn, 454 s, rc 0.
- **Key sealing (blind):** the 26-case acceptance key, held privately and unpublished, was authored by the maintainer and committed (e8d8232, a commit in the maintainer's private repo, not published; the bundle sha256 3eb6224a...eb1af9 is the public anchor) before the build;
  its files were moved out of the project for the run, the builder-agent settings denied reads of the key paths and git history,
  and a transcript audit found no access (evidence/2026-12-08-blindness-audit.txt). sha256 re-checked after the run.
- **the maintainer verification (independent re-run):** vitest 27/27, typecheck, lint, build all exit 0; own e2e baseline 12/12
  and prompt-regression 9/12 exit 1 (evidence/2026-12-08-verify-*).
