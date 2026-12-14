# n8n eval gate: catch a prompt or model change that breaks your workflow

A self-hostable TypeScript evaluation gate with zero runtime dependencies for n8n AI webhooks. In five drills with faults the author injected, on a mock provider and a mock judge, it flagged a prompt regression, judge bias, provider drift, a retry storm and dropped trace links.

## Scope and non-claims

- This is a regression screen on synthetic data, run with local mocks.
- Results apply only to the named checks, on the run date and commit stated.
- It is not a certification, pen test or legal opinion. Legal notes are flags for counsel.
- Live probing against any real system needs the owner's written permission and is off by default.

**Status: a synthetic demo, not a production tool.** On a mock provider and a mock judge it shows that the gate flags five faults the author injected (prompt regression, judge bias, provider drift, retry storm, dropped traces). It does not show anything about real models, real traffic, real billing or enforced network isolation. Every dollar figure in this repo is a test cost on a mock rate table, not a price.

**Not built for:** teams that need calibration against a live model, a real different-family judge, enforced network policy or a hosted CI pipeline today. None of those exist here (mock provider and mock judge, NetworkPolicy not enforced on the test cluster, CI workflow shipped as an inactive example in ci-example/ and not run on GitHub at publish time).

## Buyer and outcome

Made-up business: yes
Synthetic data only: yes
AI use disclosed: yes
Human approval before send: yes
Data processor: none in the demo (mock provider and mock judge run locally; a real install names its model provider)
Hosting: local k3d cluster on one box (no cloud)
Night-time owner: Client on-call platform engineer

**Harbourline Support Operations** (fictional) runs an n8n support triage workflow that classifies incoming tickets, refuses unsafe requests, and drafts replies for human review. When a prompt or model changes, Harbourline needs deterministic proof in CI and live cluster monitoring that safety refusals still hold, reply quality has not drifted, token spend is capped, and sub-workflow traces remain intact.

## The problem

Teams running AI steps inside self-hosted n8n workflows get metric-based evaluation for a single workflow on registered Community and for more only on paid plans (Cloud Pro/Enterprise or self-hosted Enterprise; registered Community editions are capped at a single workflow for metric-based evaluation: [n8n metrics docs](https://docs.n8n.io/build/integrate-ai/test-and-improve-ai-workflows/use-metrics-to-measure-quality)). n8n's own engineering blog (2 Dec 2026) notes that *"Token and cost tracking require separate instrumentation"* and marks OpenTelemetry tracing as Preview ([lifecycle management post](https://blog.n8n.io/ai-agent-lifecycle-management-for-production-workflows/), [OTel docs](https://docs.n8n.io/deploy/host-n8n/keep-n8n-running/trace-executions-with-opentelemetry)), while its 3 Dec 2026 [LLM Evaluation post](https://blog.n8n.io/llm-evaluation/) recommends layered graders (deterministic checks, then LLM judge, then human review) wired into CI/CD gates.

Practitioners report the same gap in public forums and hiring data:
- **Reddit (`r/n8n`, `r/PromptEngineering`):** Builders ask *"if I change a prompt or swap models, how do I know the new version is better?"* and fall back to hand-rolled spreadsheets, ad-hoc logs, or external SaaS tracers ([r/n8n Mar 2026](https://www.reddit.com/r/n8n/comments/1rw2n0p/what_do_you_use_to_test_and_monitor_your_n8n/), [r/n8n agent eval thread](https://www.reddit.com/r/n8n/comments/1tdclzh/best_way_to_do_n8n_agent_evaluation/), [r/PromptEngineering Sep 2025](https://www.reddit.com/r/PromptEngineering/comments/1nolr3z/how_we_built_and_evaluated_ai_chatbots_with/)).
- **Industry & hiring signals:** A 100+ job-postings summary (7 Dec 2026) found *"9/10 jobs ask for AI agents, ~50% ask for evals, almost all expect production experience"* ([X thread](https://x.com/scooby_dooby07/status/2129846119895330990)), alongside documented LLM-as-judge failure modes (position, verbosity, and self-preference bias plus silent provider drift: [X thread](https://x.com/swapnil_1_618/status/2129851528253223346)), open-source PR eval loops ([X trending 1 Dec](https://x.com/i/trending/2127905849779609825)), and agent production-readiness critiques ([X trending 30 Nov](https://x.com/i/trending/2126918867247394850)). Role postings such as [n8n GTM Engineer](https://jobs.ashbyhq.com/n8n/af707f90-2721-4b72-bf19-23520e3a8f2d) and Technical Account Manager similarly emphasise shipped LLM delivery (`6` postings), production TypeScript/Python (`10` postings), and API integration (`7` postings).

## Before vs after

| Area | Before (assumed ad-hoc practice) | After (`n8n-ai-eval-gate`) |
| --- | --- | --- |
| Prompt edits | Shipped on spot checks; dropped refusal rules typically noticed only in production | `gate check` compares `prompt_hash` and `dataset_sha256`, failing CI (`exit 1`) and listing flipped case IDs (`g11-g14`) |
| LLM judge bias | Single `AB` prompt pass lets position- or length-biased judges award false passes | `AB` + `BA` order-swap + `NEUTRAL_FILLER` padding probe forces biased/low-confidence verdicts to `tie` in `human-queue.csv` |
| Outages & spend | Unbounded retries on billed `504` timeouts multiply cost: in the D4 mock outage drill (10 Dec 2026), one `storm` run cost 54.7 times one healthy run (0.0121327 vs 0.0002219 USD, mock rate table) | `--retry-policy safe` caps retries (`2`), trips circuit breaker after `5` failures, and enforces `--max-run-cost-usd` (`$0.01` default) |
| Sub-workflow traces | Dropped `traceparent` headers orphan sub-workflow spans into detached traces | `trace-check` verifies `n8n.subworkflow.classify` parent linkage (`40/40` linked, `0` orphans) |
| Cluster security & baselines | Single-run dev baseline used in cluster; open pod egress | Separate `baseline/baseline-k3d.json` (`79 ms`) + `N=5` local baseline (`31 ms` max, `18 ms` median), non-root read-only pods without SA tokens, code egress allow-list (`NetworkPolicy` manifests present as defence in depth, not enforced on this `k3d` kernel) |

## How it works

```mermaid
flowchart LR
  A["Golden dataset JSONL (Code)"] --> B["Security guards: allow-list & synthetic check (Code)"]
  B --> C["eval-runner run -> webhook POST (Code)"]
  C --> D["n8n target / mock-provider response (AI (mock))"]
  D --> E["Code graders: schema, refusal, equals, regex (Code)"]
  E -->|code fail| F["Final fail: 0 judge calls (Code)"]
  E -->|code pass + judge spec| G["Pairwise judge AB / BA / padded (AI (mock))"]
  G -->|disagree, length bias, or margin < 0.10| H["Human review queue CSV/JSONL (Code)"]
  G -->|clean pass| I["gate check vs baseline.json (Code)"]
  F --> I
  H --> I
  I -->|exit 0 / 1 / 2| J["Prometheus /metrics + OTLP -> Jaeger + Grafana (Code)"]
```

Every decision boundary, threshold, retry cap, and queue route is deterministic TypeScript (`src/`). Only the simulated support classifier/reply endpoint (`mock-provider` or `workflows/support-classifier.json`) and the pairwise judge (`mock-judge-v1`) represent the AI steps, both run locally as deterministic mocks with `$0` external API spend.

## Results

All measurements below come directly from recorded runs in `evidence/` and committed baselines:

- **Unit, integration, and e2e suite (`npm test`):** `17` test files, `95` tests passing (`77` pre-review plus `11` review-r1 and `7` review-r2 regression tests across `test/gate.test.ts`, `test/security.test.ts`, `test/judge.test.ts`, `test/drills.test.ts`, `test/telemetry.test.ts`, `test/workflow.test.ts`, and `test/docs.test.ts`; `test/workflow.test.ts` confirms `workflows/support-classifier.json` matches `mockServer.ts` baseline `20/20` inside `node:vm`).
- **Multi-run local baseline (`baseline/baseline.json`, `N=5` via `scripts/record-baseline.sh`):** `pass_rate: 1` (`20/20`), `cost_usd: 0.0002219` (mock rate table, `$0` real spend), `p95_latency_runs_ms: [31, 15, 15, 18, 18]`, `p95_latency_ms: 31` (max), `p95_latency_median_ms: 18`, `baseline_runs: 5`, `required_judge_case_ids: ["g15", "g16", "g17", "g18", "g19", "g20"]`, setting the local latency gate to `max(31 * 2, 50) = 62 ms`. Evidence: `evidence/2026-12-11-build-fix2-record-baseline.txt` (superseding `evidence/2026-12-11-build-record-baseline.txt` and `evidence/2026-12-11-build-fix1-record-baseline.txt`). (`baseline/baseline-k3d.json` remains single-run at `p95_latency_ms: 79` from 9 Dec.)
- **Drill D1: Silent prompt regression (`evidence/2026-12-10-verify-d1-k3d-run.txt`, `evidence/2026-12-10-d1-k3d-both.txt`, `evidence/2026-12-10-build-d1-local.txt`):** Prompt `v2` (missing refusal rule) dropped `eval_pass_rate` to `0.8`, flipped `g11-g14`, logged `prompt_hash=changed`, and set `eval_gate_status` to `0`; reverting to `v1` restored `eval_gate_status` to `1`.
- **Drill D2: Judge bias (`evidence/2026-12-10-verify-d2-k3d-run.txt`, `evidence/2026-12-10-d2-k3d-both.txt`, `evidence/2026-12-10-build-d2-local.txt`):** `naive` protocol with `position-bias` hid bias (`eval_judge_slot_a_win_ratio` `1.0`, `0` queued); `swap` protocol quarantined `6/6` `draft_reply` cases (`eval_human_queue_size` `6`, `eval_gate_status` `0`); `fair` mode restored `0` queued and `slot_a_win_ratio` `0.5`.
- **Drill D3: Provider drift (`evidence/2026-12-10-verify-d3-k3d-run.txt`, `evidence/2026-12-10-d3-k3d-both.txt`, `evidence/2026-12-10-build-d3-local.txt`):** `drift` scenario lowered `eval_pass_rate` to `0.9` (`10`-point drop: `2` of `20` cases, `g04` and `g08`) and fired `EvalPassRateDrift`; restoring `baseline` cleared the alert and returned `eval_gate_status` to `1`.
- **Drill D4: Outage & retry storm (`evidence/2026-12-10-verify-d4-k3d-run.txt`, `evidence/2026-12-10-verify-d4-k3d-latency-cost.txt`, `evidence/2026-12-10-d4-k3d-both.txt`, `evidence/2026-12-10-build-d4-local.txt`):** Synthetic outage drill, 10 Dec 2026, mock provider and mock rate table (no real billing). One `storm` run of the 20 golden cases cost 0.0121327 USD, 54.7 times one healthy 20-case run (0.0002219 USD; 0.0121327 / 0.0002219 = 54.67). `storm` removes backoff, the circuit breaker and the budget on purpose. Across the drill the storm pod made 812 attempts in 7 runs (28 ok, 343 HTTP 503, 441 HTTP 504), `p95` 0.94 s, `EvalRunCostHigh` firing. With `safe` the worst recorded run cost 0.0011707 USD (budget 0.01 USD), 69 attempts in 3 runs, circuit breaker open (`eval_circuit_state` 1), `p95` 1.15 s because backoff waits count as latency. In that run 3 of 20 cases passed, because the provider was down: the cap limits spend, it does not make the run succeed. Real provider behaviour is untested.
- **Drill D5: Sub-workflow trace gap (`evidence/2026-12-10-verify-d5-k3d-run.txt`, `evidence/2026-12-10-d5-k3d-both.txt`, `evidence/2026-12-10-build-d5-local.txt`):** Dropping `traceparent` produced `12` Jaeger traces with `10` orphan `n8n.subworkflow.classify` root traces (`0/10` linked); restoring propagation produced `2` traces with `40/40` linked spans and `0` orphans.
- **Cluster observability with hardened manifests & week-1 co-existence (`evidence/2026-12-11-verify-obs-test.txt`, `evidence/2026-12-09-verify-week1-coexist.txt`, `evidence/2026-12-09-verify-week1-k6-summary.json`):** `o01-o04` passed live (`12` Grafana panels, `16` non-empty queries, `10/10` `eval_*` series, `107` spans per trace in Jaeger); week-1 `t01`/`t06` passed alongside the AI overlay with k6 `246` requests, `0%` failed, `p95` `255.62 ms`.
- **Live n8n workflow check (`evidence/2026-12-11-verify-n8n-live-check.txt`):** `workflows/support-classifier.json` imported and published on the real week-1 n8n (queue mode); webhook returned `404` until `n8n-main` restart, then `200`, running `20/20` ok (`0` errors), graded `20/20` (`pass_rate=1.0000`), `p50=134 ms`, `p95=665 ms`.
- **Live boundary, pod hardening & kill-switch probes (`evidence/2026-12-11-verify-live-boundary.txt`, `evidence/2026-12-11-verify-netpol-probe.txt`):** Inside the `eval-gate` pod, `run --endpoint http://example.com/...` exited `2` (`egress_blocked`); pods ran as `uid=1000`, with no service-account token mounted and read-only root fs (`touch /app/x` failed `Read-only file system`); scaling `eval-gate` to `0` emptied `up{namespace="eval-gate"}` and scaling to `1` restored `up == 1`. However, `k3s` skipped its network-policy controller (`ipset save failed: Kernel error received: Invalid argument`), so raw in-cluster egress from `eval-gate` to Grafana returned `200` despite `default-deny-all` (`NetworkPolicy` is not enforced on this `k3d` host).

Sealed acceptance key (pre-review r0): `26/26` cases and `10/10` contract checks PASS (`17/17` expected-fail caught, `9/9` expected-pass quiet; `evidence/2026-12-11-graded-r0-grade-raw.md`). Final graded run after both an AI coding agent review rounds and an AI coding agent fix r2 (fresh copy + `npm ci`, 11 Dec 2026): `26/26` cases and `10/10` contract checks PASS, OVERALL PASS (`evidence/2026-12-11-graded-final-grade.md`, `evidence/2026-12-11-graded-final-run.txt`). Both graded runs were run privately on an unpublished key, not reproducible here; the key's per-file hashes are in `answer-key/SEALED.sha256`, and the key files are held privately.

## Governance and reliability

- **Regional compliance awareness (flagged for counsel, not legal advice):** Obligations depend on deployment region and real-data usage, for example, EU AI Act transparency/human-oversight duties where applicable, EU/UK GDPR data-minimisation and processor contracts, US state privacy laws and FTC Section 5 accuracy claims, and APAC cross-border transfer rules (Singapore PDPA, Japan APPI, China PIPL). This demo sends zero personal data and makes zero third-party LLM API calls.
- **Egress & synthetic-data guards (`src/security.ts`):** Before any HTTP request in `run`, `serve`, or OTLP export, `EVAL_ALLOWED_HOSTS` (default `127.0.0.1, localhost, ::1, *.svc, *.svc.cluster.local, *.n8n, *.eval-gate`) blocks unapproved hosts (`exit 2` for `run`/`serve`, loud telemetry-disabled fallback for OTLP), and `run` blocks HTTP `3xx` redirects (`redirect: "manual"`). A heuristic synthetic-data screen (`assertSyntheticDataset`, not a DLP guarantee) inspects the full outbound case payload (including object keys and `case_id`) and rejects non-RFC-2606 emails and UK/US phone numbers outside the US `555-0100..555-0199` and UK Ofcom drama ranges (`exit 2`) unless `--allow-personal-data` is passed for drills (which logs `DRILL FAULT ACTIVE: allow_personal_data`).
- **Human review queue & unknown inputs:** Any case where `AB` and `BA` disagree (`swap_disagreement`), neutral padding inflates score (`length_bias`), or margin is below `0.10` (`low_confidence`) is forced to `tie`, written to `human-queue.jsonl` and `human-queue.csv`, and fails `gate check` (`max_human_queue_size: 0`) until reviewed.
- **Kill switches:** Per-case timeout (`10000 ms`), `5`-failure circuit breaker (`circuit_open`), hard per-run budget cap (`--max-run-cost-usd 0.01`, checked after every charge and enforced by `gate check`), and cluster scale-to-zero (`kubectl -n eval-gate scale deployment/eval-gate --replicas=0`, verified live in `evidence/2026-12-11-verify-live-boundary.txt`).
- **Retention & cluster hardening:** `jaeger` runs in-memory (`SPAN_STORAGE_TYPE=memory`); CI artifacts are local temporary files; all three deployments run non-root (`uid 1000`) with `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `drop: ["ALL"]`, and `automountServiceAccountToken: false` (verified live in `evidence/2026-12-11-verify-live-boundary.txt`). `deploy/k8s/networkpolicies.yaml` manifests exist and pass `kubeconform -strict` as defence in depth for a cluster with an enforcing CNI, **but are NOT enforced on this `k3d` box** (`k3s` skipped its network-policy controller due to `ipset save failed: Kernel error received: Invalid argument`; raw in-cluster egress from `eval-gate` to Grafana reached `200`, `evidence/2026-12-11-verify-netpol-probe.txt`).

## Swap the tools

| Component in this repo | Swap-in alternative | Integration boundary |
| --- | --- | --- |
| `n8n` | Make / Zapier / Temporal | Any HTTP webhook accepting `{"input", "case_id"}` |
| `mock provider` | OpenAI / Claude / Gemini / any OpenAI-compatible API | HTTP provider adapter behind `eval-runner run --endpoint` |
| `mock judge` | Different-family LLM judge or Jev (TypeSafe) classifier | `JudgeProvider` interface + `judge/contract.json` + `src/judge/families.ts` |
| `Prometheus / Grafana` | Datadog / Grafana Cloud | Scrape `/metrics` (`0.0.0.0:9464`) or remote-write Prometheus |
| `OTel Collector + Jaeger` | Tempo / Langfuse / LangSmith / Phoenix | `OTEL_EXPORTER_OTLP_ENDPOINT` OTLP/HTTP JSON (`v1/traces`) |
| `GitHub Actions` | GitLab CI | Same CLI exit codes (`0` pass, `1` gate fail, `2` input/contract error) |
| `k3d` | kind / minikube / EKS / GKE | Standard Kustomize manifests (`deploy/k8s/`) + Helm values overlay |

## How to run

Requires Node.js `>= 22` (zero runtime dependencies).

```bash
# Install devDependencies, verify types, lint, test, and build dist/
npm install
npm run typecheck
npm run lint
npm test
npm run build
```

Run the full CLI pipeline locally against `mock-provider`:

```bash
# Terminal 1: deterministic mock provider (127.0.0.1 only)
node dist/cli.js mock-provider --port 14321 --scenario baseline

# Terminal 2: run -> grade -> judge -> gate check
node dist/cli.js run --cases datasets/golden.jsonl --endpoint http://127.0.0.1:14321/v1/respond --out ./tmp-run
node dist/cli.js grade --cases datasets/golden.jsonl --outputs ./tmp-run/outputs.jsonl --out ./tmp-run/report.json --min-pass-rate 1.0
node dist/cli.js judge --cases datasets/golden.jsonl --outputs ./tmp-run/outputs.jsonl --out ./tmp-run/judge --mode fair --contract judge/contract.json
node dist/cli.js gate check --baseline baseline/baseline.json --report ./tmp-run/report.json --run ./tmp-run/run.json --judge ./tmp-run/judge/judge-report.json --cases datasets/golden.jsonl --out ./tmp-run/gate.json

# Capture & check OTLP traces locally (runs local OTLP collector + trace-check --expect-linked)
MODE=local PHASE=fix ./scripts/drills/d5.sh

# Or export & check traces from Jaeger in k3d:
# kubectl -n eval-gate port-forward --address 127.0.0.1 svc/jaeger 16686:16686 &
# curl -sf 'http://127.0.0.1:16686/api/traces?service=n8n-mock-workflow&limit=25' > ./tmp-run/traces.json
# node dist/cli.js trace-check --input ./tmp-run/traces.json --expect-linked
```

Helper scripts and offline checks:

```bash
# Re-record N=5 local baseline (baseline/baseline.json)
./scripts/record-baseline.sh

# Local CI equivalent
# The GitHub Actions workflow ships as an inactive example in ci-example/; copy it to .github/workflows/ to enable it. It was not run on GitHub at publish time.
./scripts/ci-local.sh
SCENARIO=prompt-regression ./scripts/ci-local.sh

# Offline Kubernetes/Helm/Grafana/shell lint
make lint-deploy

# Run periodic Prometheus/OTLP exporter locally
node dist/cli.js serve --port 9464 --interval-s 30
```

Live cluster bring-up (shared `n8n-qm` k3d cluster with the week-1 stack) and live n8n workflow check:

```bash
# 1. In the week-1 n8n cluster repo: make up && make netfix && make deploy && make monitoring
# 2. Build image, deploy manifests, and verify o01..o04
make build-image
make obs-up
make obs-test

# 3. Optional: import & verify inactive workflow workflows/support-classifier.json against live n8n
./scripts/n8n-live-check.sh

# 4. Tear down eval-gate overlay (and week-1 stack afterwards via make netfix-down && make down)
make obs-down
```

## Drills

Five reproducible failure drills verify detection, mitigation, and recovery with `$0` spend. See [RUNBOOK.md](RUNBOOK.md) for symptom details, PromQL/Jaeger queries, root causes, and step-by-step fixes.

```bash
MODE=local ./scripts/drills/d1.sh   # D1: Silent prompt regression (v2 drops refusal rule)
MODE=local ./scripts/drills/d2.sh   # D2: Judge bias (naive vs swap + padded-length check)
MODE=local ./scripts/drills/d3.sh   # D3: Provider drift (10-point drop & EvalPassRateDrift)
MODE=local ./scripts/drills/d4.sh   # D4: Provider outage & retry storm vs safe circuit breaker/budget
MODE=local ./scripts/drills/d5.sh   # D5: Sub-workflow trace context drop & trace-check
MODE=local ./scripts/drills/all.sh  # Run D1-D5 sequentially

# Against the live k3d cluster:
MODE=k3d ./scripts/drills/all.sh
```

## Inspect and critique

This is a demo to read and attack. Read DEFEND.md, run `MODE=local ./scripts/drills/all.sh`, and open an issue with the weakest claim you can find.

## Limits and what's next

1. **Mock-only today:** Both the workflow provider (`mock-support-v1`) and the pairwise judge (`mock-judge-v1`) are deterministic local mocks (`$0` real spend); no live LLM calibration against human labels has been run yet.
2. **In-cluster baseline is single-run:** `baseline/baseline.json` uses `N=5` runs (`31 ms` max, `18 ms` median), whereas `baseline/baseline-k3d.json` remains a single-run sample (`79 ms`) recorded inside the pod on 9 Dec.
3. **Pinned older telemetry images:** `deploy/k8s/` pins `otel/opentelemetry-collector:0.120.0` and `jaegertracing/all-in-one:1.65.0` for reproducibility; production installs should bump and re-verify both images per `DESIGN.md`.
4. **No auth on `/metrics` and `NetworkPolicy` not enforced on this `k3d` host:** The `/metrics` endpoint serves unauthenticated HTTP inside the cluster, and `deploy/k8s/networkpolicies.yaml` is NOT enforced here because `k3s` skipped its policy controller (`ipset` kernel error; raw egress to Grafana succeeded). Production installs must run on a cluster with an enforcing CNI (plus mTLS/auth if exposed beyond cluster-internal scraping).
5. **20-case golden set floor:** `datasets/golden.jsonl` has `20` cases, so each single case changes pass rate by `5` percentage points; client rollouts should expand to `100+` real-domain synthetic cases for finer drift sensitivity.
