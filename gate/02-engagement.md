# P2: Engagement Design

Exclusions: 5
Done tests: 12

## Outcome

- **By when:** 11 Dec 2026.
- **Which number:** Golden-suite pass rate (`1.00` on `20/20` synthetic cases), `p95` latency (`31 ms` max / `18 ms` median across `5` runs in `baseline/baseline.json`, below the `50 ms` floor), mock run cost (`$0.0002219`, bounded below the `$0.01` hard cap), `5/5` failure drills (`D1`-`D5`), and `95/95` automated unit/e2e tests across `17` test files.
- **From what to what:** From unmeasured n8n AI workflow edits with no regression gate, no judge bias checks, no cost/retry caps, and unlinked sub-workflow traces to a self-hostable eval gate with layered code + bias-checked judge grading, bounded retries, W3C trace linkage, and live `k3d` observability.
- **Proven how:** `12` binary done tests (`E01`-`E12`) covering `npm test` (`17` files / `95` tests), `make lint-deploy`, `scripts/ci-local.sh`, `scripts/drills/d1.sh`-`d5.sh` (`MODE=local` and `MODE=k3d`), `tests/obs/o01`-`o04` (`evidence/2026-12-11-verify-obs-test.txt`), live `n8n` queue-mode check (`evidence/2026-12-11-verify-n8n-live-check.txt`), plus the `26`-case sealed acceptance key (`evidence/2026-12-11-graded-r0-grade-raw.md` pre-review r0 `26/26`; final post-fix run follows fix round 2).

## Scope

Smallest working build that proves the target numbers:

1. **`eval-runner` CLI (`Node >= 22`, zero runtime dependencies):** Subcommands `run`, `grade`, `mock-provider`, `judge`, `gate baseline`, `gate check`, `trace-check`, and `serve`, enforcing `src/security.ts` egress allow-listing and synthetic-data guards on `run` and `serve`.
2. **Layered graders and independent judge:** Pre-grader `missing_output`/`empty_output` gate (`src/report.ts`), deterministic code graders (`regex_refusal`, `json_schema`, `equals`, `contains`, `not_contains`), pinned `judge/contract.json` (`mock-judge-v1`, different model family from `mock-support-v1`), `swap` (`AB`/`BA` + padded-length check), and local `human-queue.jsonl` / `human-queue.csv`.
3. **n8n target workflow and synthetic golden suite:** Inactive `workflows/support-classifier.json` (`active: false`, `0` `credentials`, pure-JS `Code` node matching baseline mock responses byte-for-byte) and `datasets/golden.jsonl` (`20` synthetic cases).
4. **Observability, deployment, and incident drills:** `deploy/k8s/` hardened manifests (`eval-gate`, `otel-collector`, `jaeger`, `NetworkPolicy`, `ServiceMonitor`, `PrometheusRule`), Grafana `AI Quality` dashboard (`deploy/grafana/ai-quality.json`), `RUNBOOK.md`, and `scripts/drills/d1.sh`-`d5.sh`.

## Done tests

| ID | Check | Binary pass condition |
|---|---|---|
| E01 | `npm run typecheck && npm run lint && npm run build` | Exits `0` with zero TypeScript or ESLint errors |
| E02 | `npm test` | `17` test files / `95` tests pass (`0` failures) |
| E03 | `make lint-deploy` | `yamllint`, `kubeconform -strict`, `jq`, `shellcheck`, and `helm template` all exit `0` |
| E04 | `./scripts/ci-local.sh` | Exits `0` on `baseline` (`Overall Gate: PASS`) and `1` on `prompt-regression`, `drift`, `outage`, `slow` |
| E05 | Egress allow-list (`test/security.test.ts`) | `"F2a: egress allow-list"` passes; external/non-allowlisted hosts fail (`exit 2`) before any HTTP request |
| E06 | Synthetic-data guard (`test/security.test.ts`) | `"F2b: synthetic-data guard"` passes; real-format emails/phones blocked on `run`/`serve` unless `--allow-personal-data` is set |
| E07 | Target workflow (`test/workflow.test.ts`) | `workflows/support-classifier.json` has `active: false`, `0` `credentials`, `0` outbound calls, and matches `20/20` golden cases |
| E08 | `D1` prompt regression (`d1.sh` + `test/drills.test.ts`) | `prompt-regression` flips `g11`-`g14`, `prompt_hash` changes, `gate check` exits `1`; reverting restores `exit 0` |
| E09 | `D2` judge bias (`d2.sh` + `test/judge.test.ts`) | `swap` catches `position-bias`/`length-bias` (`6` queued in `human-queue.jsonl`/`.csv`, `gate` exits `1`); contract/family error exits `2` |
| E10 | `D3` drift & dataset SHA (`d3.sh` + `test/drills.test.ts`) | `drift` drops pass rate and fires `EvalPassRateDrift`; mismatched dataset exits `2` with `dataset_sha256_mismatch` |
| E11 | `D4` outage containment (`d4.sh` + `test/drills.test.ts`) | `safe` caps retries at `2`, trips breaker at `5`, enforces `$0.01` hard cost cap (`budget_exceeded`) vs `$0.0121327` storm |
| E12 | `D5` trace linkage & `obs-test` (`d5.sh` + `tests/obs/o01`-`o04`) | `o01`-`o04` pass in `k3d`; `trace-check --expect-linked` exits `0` with `0` orphans (`40/40` linked) |

## Exclusions

1. **Live external LLM API calls:** All eval and judge runs use deterministic local mocks (`mock-support-v1`, `mock-judge-v1`); real OpenAI/Anthropic/Google API keys and billing are out of scope.
2. **Production n8n workflow activation:** `workflows/support-classifier.json` remains `active: false` with `0` credentials; connecting live ticketing systems or customer webhooks is excluded.
3. **Real customer support datasets:** Only synthetic cases (`datasets/golden.jsonl`) are used; gathering `100+` real anonymised production traces is deferred.
4. **Remote GitHub Actions runs and Alertmanager paging:** The GitHub Actions workflow (`ci-example/eval-gate.yml`) is validated locally via `scripts/ci-local.sh`. The GitHub Actions workflow ships as an inactive example in ci-example/; copy it to .github/workflows/ to enable it. It was not run on GitHub at publish time. `alertmanager.enabled` stays `false`.
5. **Enforced `NetworkPolicy` CNI and production Ingress TLS/auth:** `deploy/k8s/networkpolicies.yaml` passes `make lint-deploy` (`kubeconform -strict`), **but is NOT enforced on this `k3d` box** (`k3s` skipped its policy controller due to an `ipset` kernel error; raw in-cluster egress to Grafana succeeded, `evidence/2026-12-11-verify-netpol-probe.txt`), so kernel-level network policy enforcement and public Ingress TLS/authentication are out of scope on this lab box.

## Run cost and residual risk

- **Run cost:** `$0` real third-party API spend per eval run; all cost figures use the synthetic mock pricing table in `src/pricing.ts` (`$0.10/1M` input tokens, `$0.40/1M` output tokens), averaging `$0.0002219` per 20-case baseline run (see `gate/06-economics.md`).
- **Residual risk:** By accepting this reference build, the client accepts that real LLM provider accuracy/latency/cost is unmeasured, `NetworkPolicy` requires an enforcing CNI in production, Alertmanager paging is off, and human review capacity is required before any live customer replies are enabled.
