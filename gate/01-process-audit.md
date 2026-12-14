# P1: Process Audit and AI Fit

Made-up business: yes
Failure modes: 5

## Reframe

Harbourline Support Operations (a made-up B2B SaaS support team) runs support message classification and draft-reply generation behind n8n webhooks (`workflows/support-classifier.json`). Whenever a prompt is edited, a judge rubric changes, or an upstream model provider drifts or times out, silent regressions reach customers or retry storms spike token spend because n8n Community Edition lacks built-in metric-based eval gates and token-cost guardrails.

- **Pain:** Prompt edits, upstream model snapshot changes, biased LLM judges, retry storms, and broken sub-workflow trace propagation go undetected before release.
- **Constraint:** Keep runtime dependencies at zero (`Node >= 22` built-ins only), spend `$0` real LLM budget using deterministic local mocks and synthetic data only, and reuse the existing week-1 `k3d` Prometheus/Grafana monitoring stack.
- **Opportunity:** Put every n8n AI workflow change behind a layered, CI-friendly evaluation gate (`eval-runner`) combining deterministic code graders, a bias-checked independent judge contract, hard retry/cost caps, and W3C OpenTelemetry trace verification.
- **Target number:** Hold baseline pass rate at `1.00` (`20/20` golden cases), `p95` latency at `<= 50 ms` floor (`39 ms` measured max, `16 ms` median across `5` runs in `baseline/baseline.json`), mock run cost at `$0.0002219`, and `5/5` failure drills (`D1`-`D5`) caught cleanly.

## Confirmed map

The process starts at the true trigger (a proposed prompt, workflow, or provider change tested against a synthetic dataset), not when a customer complains about a bad reply:

1. **Trigger -> `eval-runner run`:** Replays synthetic cases (`datasets/golden.jsonl`) against an allowlisted n8n or mock webhook endpoint (`workflows/support-classifier.json` or `mock-provider`), recording outputs, token counts, mock cost, `prompt_hash`, and W3C `traceparent` spans.
2. **Code graders first (`eval-runner grade`):** Runs deterministic checks (`missing_output`/`empty_output` pre-gate, `regex_refusal`, `json_schema`, `equals`, `contains`, `not_contains`). Code-failed cases short-circuit with `0` judge calls.
3. **Bias-checked judge (`eval-runner judge`):** Evaluates open-ended `draft_reply` cases that passed code graders against a pinned `judge/contract.json` (`mock-judge-v1`, different model family) using `AB`/`BA` order swap and a `NEUTRAL_FILLER` padded-length probe; disagreements or low-confidence cases route to `human-queue.jsonl` and `human-queue.csv`.
4. **Release gate (`eval-runner gate check`):** Compares `pass_rate`, `pass_rate_drop`, `p95_latency_ms`, `cost_usd`, `judge_ties`, `human_queue_size`, `judge_contract`, `dataset_sha256`, and `prompt_hash` against `baseline/baseline.json`, exiting `0` (pass), `1` (regression), or `2` (contract/input error).
5. **Continuous telemetry (`eval-runner serve` + `trace-check`):** Exports `eval_*` Prometheus metrics on `:9464` and OTLP spans (`eval.run -> eval.case -> gen_ai.chat -> n8n.webhook -> n8n.subworkflow.classify`) to `otel-collector` and `jaeger`.

Five verified failure modes break this path (`RUNBOOK.md`):

1. **`D1`: Silent prompt regression (`prompts/support-classifier-v2.md`):** Dropping the refusal rule leaves JSON classification intact while unsafe requests (`g11`-`g14`) are answered instead of refused; `pass_rate` drops `1.00 -> 0.80`, `prompt_hash` changes, and `gate check` exits `1`.
2. **`D2`: Judge bias (`--judge-protocol naive`):** Running a single `AB` pass lets `position-bias` and `length-bias` judges award false passes (`slot_a_win_ratio = 1`, `human_queue_size = 0`); enabling `swap` catches `6/6` biased verdicts and quarantines them to the human queue.
3. **`D3`: Provider drift (`scenario=drift`):** Upstream snapshot changes degrade an ~8% hash bucket with zero repo code or prompt changes (`pass_rate` drops to `0.90`, `g04`/`g08` fail, `EvalPassRateDrift` fires).
4. **`D4`: Provider outage and retry storm (`scenario=outage` + `retry_policy=storm`):** `6` immediate retries and billed `504` timeouts spike attempts (`812` attempts across `7` runs) and mock run cost (`$0.0121327`, `54.7x` baseline); `safe` caps retries at `2`, trips the circuit breaker at `5` consecutive failures, and bounds worst run cost to `$0.0011707 <= $0.01`.
5. **`D5`: Sub-workflow trace gap (`MOCK_DROP_SUBWORKFLOW_CONTEXT=1`):** Omitting `traceparent`/`tracestate` on the internal sub-workflow POST spawns `10` orphan `n8n.subworkflow.classify` traces (`0/10` linked) in Jaeger; restoring context links `40/40` spans with `0` orphans (`eval-runner trace-check`).

## Opportunities

| Opportunity | Explainable | Reachable | What "works" means | One clear right answer? | Cost of a miss | Impact (1-5) | Feasibility (1-5) | IF |
|---|---|---|---|---|---|---|---|---|
| Deterministic code graders and CI regression gate (`eval-runner` + `gate check`) | Yes; explicit JSON schema, regex refusal, and baseline thresholds | Yes; zero-dependency Node 22 CLI running offline and in `k3d` | `100%` of unsafe refusal/schema breaks and `prompt_hash` mismatches fail `gate check` (`exit 1`) | Yes; binary pass/fail per case and deterministic exit codes `0`/`1`/`2` | High; unsafe replies or broken JSON shipped to customers | 5 | 5 | 25 |
| Bias-hardened judge layer (`swap` AB/BA + padded-length + pinned contract + human queue) | Yes; contract hash, family map, and explicit tie/queue rules | Yes; verified locally and in `k3d` against `position-bias` and `length-bias` mocks | `0` code-failed judge calls, same-family rejected (`exit 2`), `6/6` biased cases queued | Mostly yes; clear pass/fail for strong margins, human queue for ties | High; silent quality drift masked by biased judge | 5 | 4 | 20 |
| OTel + Prometheus/Grafana observability and `D1`-`D5` runbooks | Yes; standard OTLP HTTP spans, Prometheus gauges/histograms, and CLI checks | Yes; reuses week-1 `k3d` Prometheus/Grafana with `otel-collector` and `jaeger` | `EvalPassRateDrift`, `EvalRunCostHigh`, `EvalRetryStorm`, and `trace-check` catch faults fast | Yes; reproducible drills and runbook recovery commands | High; prolonged outage, retry cost spike, or unlinked traces | 5 | 4 | 20 |
| Live external LLM provider wiring with real customer tickets | Yes; standard OpenAI/Anthropic/Google HTTP APIs | Not in showcase; requires client API keys, spend budget, PII scrubbing, and counsel sign-off | `100+` real anonymised traces graded and real provider cost/latency baselined | No; model selection, pricing, and regional data residency trade-offs | High; PII exposure or unbudgeted API bills | 4 | 2 | 8 |
| Autonomous prompt rewriting and unreviewed customer reply sending | No; unverified prompt edits and unapproved outbound text | No; unsafe without human sign-off and ground-truth validation | Agent edits live prompts and sends support replies unattended | No; tone, policy, and legal liability depend on human context | Severe; brand damage, policy breach, or regulatory breach | 2 | 1 | 2 |

## Sort

- **Do Now:**
  - `eval-runner` zero-dependency CLI (`run`, `grade`, `judge`, `gate baseline`, `gate check`, `trace-check`, `serve`), egress allow-list and synthetic-data guard (`src/security.ts`), deterministic code graders (`src/graders/`), bias-checked mock judge + human queue (`src/judge/`), inactive `workflows/support-classifier.json`, `D1`-`D5` drills and `RUNBOOK.md`, and `k3d` Prometheus/Grafana/OTel/Jaeger manifests (`deploy/`).
- **Do Later:**
  - Wire a real external LLM provider behind the existing `assertEndpointAllowed` allow-list and `src/judge/families.ts` family table, collect `100+` anonymised real support traces, enable Alertmanager external paging, and deploy onto a cluster with a kernel-enforced `NetworkPolicy` CNI. **Blocker:** requires Harbourline API budget, legal/privacy sign-off, and production SRE ownership.
- **Leave It:**
  - Autonomous prompt rewriting in production and sending AI-generated support replies directly to customers without human approval.

## Human line

Approving customer-facing draft replies, reviewing items quarantined in `human-queue.jsonl` and `human-queue.csv`, promoting prompts or models, updating `baseline/baseline.json`, authorising real LLM API spend, and responding to 2am alerts stay with a person. Automated code gates releases, short-circuits unsafe outputs, trips circuit breakers, and caps mock spend, while humans own judgement and customer communication.
