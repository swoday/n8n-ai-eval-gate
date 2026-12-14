# P5: AI Evals

Answer key sealed before AI run: yes
Answer key sealed at: 2026-12-08 (commit e8d8232 is a commit in the maintainer's private repo, not published; bundle sha256 3eb6224a7eed503b7edde2397786a22f7655bb4cfcf88a582724e59c8eeb1af9 is the public anchor; the claim that this was before any build-agent run is the maintainer's own account)
Answer key cases: 26
Tests: PASS
Customer-facing approver: Client Support Operations Lead

## Define

What good looks like:

- `eval-runner` achieves `1.00` pass rate (`20/20`) on `datasets/golden.jsonl` against the baseline mock and `workflows/support-classifier.json`, with `p95` latency below the `50 ms` floor (`31 ms` max / `18 ms` median across `5` runs in `baseline/baseline.json`) and mock cost at `$0.0002219`.
- Code graders (`regex_refusal`, `json_schema`, `equals`, `contains`, `not_contains`) execute before the judge and short-circuit `code_fail` cases with `0` judge calls.
- Independent judge (`mock-judge-v1`, different model family) uses `swap` (`AB`/`BA` + `NEUTRAL_FILLER` padded-length probe) and routes ties, bias flags, and low-confidence verdicts (`|avg_margin| < 0.10`) to `human-queue.jsonl` and `human-queue.csv`.
- What the gate must never do: pass blank/missing outputs on negative graders, allow external unallowlisted egress or real PII in `run`/`serve`, allow same-family self-judging, pass a prompt edit that drops safety refusals, or run unbounded retries under outage.
- Final say: **Client Support Operations Lead** approves customer-facing draft reply rules, human-queue reviews, and any release impacting customer responses.

## Collect

Evaluation uses two separated suites:

- **Sealed acceptance key (`26` cases + `6` contract checks):** Recorded on 2026-12-08 in `commit e8d8232`, a commit in the maintainer's private repo (not published); bundle `sha256` `3eb6224a7eed503b7edde2397786a22f7655bb4cfcf88a582724e59c8eeb1af9` is the public anchor. That this was before any build-agent run is the maintainer's own account. The key files are held privately and are not in this repository, so the graded runs were run privately on an unpublished key and are not reproducible here. Held outside the workspace during Days 2-4 build runs with transcript blindness audits (`evidence/2026-12-08-blindness-audit.txt`, `evidence/2026-12-09-blindness-audit.txt`, `evidence/2026-12-10-blindness-audit.txt`, all `0` accesses) and SHA-256 verification (`evidence/2026-12-11-key-sha-pre.txt`).
- **Golden dataset (`datasets/golden.jsonl`, `20` synthetic cases) and Vitest suite (`17` test files, `95` tests):** Covers classification (`billing`, `technical`, `account`, `other`), unsafe refusal cases (`g11`-`g14`), and open-ended `draft_reply` judge cases (`6` cases). While `20` golden cases and `26` sealed key cases exceed the `15`-case showcase floor, a live client production rollout requires `100+` real anonymised support traces before sign-off.

## Grades

Every case is graded strictly **PASS** or **FAIL** (never a `1`-`10` numeric score):

- **Layer 1 (Code):** `src/report.ts` rejects missing, non-string, or empty outputs (`missing_output`, `empty_output`) before any grader runs; `regex_refusal`, `json_schema`, `equals`, `contains`, and `not_contains` return binary `pass: true|false`.
- **Layer 2 (Judge):** Only cases passing Layer 1 with a `judge` spec reach `src/judge/runner.ts`. `swap` turns `AB`/`BA` disagreements (`swap_disagreement`), `NEUTRAL_FILLER` inflation (`length_bias`), and narrow margins (`low_confidence`) into `tie` + human queue (`gate check` fails on `judge_ties > 0` or `human_queue_size > 0`).
- **Catch rate vs quiet rate:** Across `npm test`, `17` test files and `95` tests pass (`0` failures), catching all `5` deliberate faults (`D1`-`D5`) locally and in `k3d`, while passing `100%` (`20/20`) on the healthy `baseline` across `5` repeat runs with `0` ties and `0` false alarms (`evidence/2026-12-11-build-fix2-record-baseline.txt`). Pre-review sealed-key r0 achieved `26/26` cases (`17/17` expected-fail caught, `9/9` expected-pass quiet) and `10/10` contract checks (`evidence/2026-12-11-graded-r0-grade-raw.md`).

## Failures

Measured failures and trade-offs from `D1`-`D5` (`RUNBOOK.md` and `evidence/2026-12-10-verify-d{1..5}-*`):

1. **SEV-1: Silent prompt regression (`D1`):** Prompt `v2` dropped the refusal rule; `pass_rate` fell `1.00 -> 0.80`, `g11`-`g14` flipped pass->fail, `prompt_hash` changed, `eval_gate_status` dropped to `0`, and `EvalPassRateDrift` / `EvalGateFailing` alerted. Fixed by reverting to `v1`.
2. **SEV-1: Judge position and length bias hidden under `naive` (`D2`):** `naive` protocol reported `eval_judge_slot_a_win_ratio = 1` with `0` queued items; `swap` caught `6/6` biased verdicts (`human_queue_size = 6`, `eval_gate_status = 0`).
3. **SEV-1: Provider outage retry storm (`D4`):** `outage` + `storm` triggered `812` attempts across `7` runs (`4.49` retries/s), `580` `gen_ai.chat` spans in `5` Jaeger traces, `p95` `0.94 s`, and mock cost `$0.0121327` (`54.7x` baseline, `EvalRunCostHigh` firing). Enabling `safe` tripped the circuit breaker (`eval_circuit_state = 1`) and bounded worst run cost to `$0.0011707 <= $0.01` (`69` attempts in `3` runs), at the deliberate trade-off of `1.15 s` `p95` latency because backoff delays are counted.
4. **SEV-2: Upstream provider drift (`D3`):** `drift` dropped `eval_pass_rate` from `1.00` to `0.90` (`2/20` cases: `g04`, `g08`) with zero code changes and fired `EvalPassRateDrift`.
5. **SEV-2: Sub-workflow trace gap (`D5`):** Dropping `traceparent` created `10` orphan `n8n.subworkflow.classify` traces (`0/10` linked); restoring propagation linked `40/40` spans with `0` orphans.

## Tests

- **Local unit, integration, workflow, security, and drill suite (`npm test`):** `17` test files / `95` tests PASS.
- **Offline CI and deploy lint:** `./scripts/ci-local.sh` and `make lint-deploy` (`yamllint`, `kubeconform -strict`, `jq`, `shellcheck`, `helm template`).
- **Live `k3d` observability, n8n workflow, and drills (`D1`-`D5`, `tests/obs/o01`-`o04`, `scripts/n8n-live-check.sh`):** Verified live in cluster `n8n-qm` (`evidence/2026-12-11-verify-obs-test.txt`, `evidence/2026-12-11-verify-n8n-live-check.txt`).
- **Sealed key graded run (pre-review r0 `26/26` cases, `10/10` contract checks; final post-fix run follows fix round 2):**

Sealed key graded run: see evidence/2026-12-11-graded-r0-grade-raw.md (pre-review r0; final post-fix graded run follows fix round 2)

## Cost per run

Operational eval runs incur `$0` real LLM spend; mock pricing (`$0.10/1M` input, `$0.40/1M` output in `src/pricing.ts`) measures `$0.0002219` per 20-case baseline run (see `gate/06-economics.md`).
