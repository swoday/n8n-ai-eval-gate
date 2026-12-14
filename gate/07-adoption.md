# P7: Adoption and Capability Building

Build owner: Client Platform Engineer
Dependency owner: Client Infrastructure / SRE Team
Flag owner: Client Support Operations Lead
Change owner: Client Engineering Manager
Night-time owner: Client on-call platform engineer
Adoption target promised: no

## Intended users

1. **Client Support Operations Engineers:** Maintain synthetic golden cases (`datasets/golden.jsonl`), review items quarantined to `human-queue.jsonl` and `human-queue.csv`, and obtain approval from the **Client Support Operations Lead** before promoting prompt or draft-reply changes.
2. **Client Platform / SRE Engineers:** Run `scripts/ci-local.sh` in CI, operate the `eval-gate` / `otel-collector` / `jaeger` deployment on `k3d` or production Kubernetes, monitor the Grafana `AI Quality` dashboard, and execute `RUNBOOK.md` (`D1`-`D5`) and kill switches at 2am.

Behaviour this build depends on:

- Support engineers keep real customer data out of test fixtures (`assertSyntheticDataset`) and treat `human-queue.csv`/`.jsonl` items as mandatory human review gates rather than lowering `max_judge_ties` or `max_human_queue_size`.
- Platform engineers keep `retry_policy=safe` (`maxRetries=2`, `circuitBreakerThreshold=5`, `$0.01` budget cap) and `judge_protocol=swap` as defaults and never commit baseline updates (`baseline/baseline.json`) without reviewing `prompt_hash`, `dataset_sha256`, and flipped cases.

## Known and unproven

Because Harbourline Support Operations is a made-up business with no live staff to observe, real team adoption is unmeasured.

- **Known (verified locally and in `k3d`):**
  - `npm test` (`17` test files, `95` tests), `make lint-deploy`, and `scripts/ci-local.sh` run deterministically with zero runtime dependencies.
  - `D1`-`D5` failure drills (`RUNBOOK.md`) catch silent prompt regressions, biased judges, provider drift, retry storms, and orphan sub-workflow traces both offline (`MODE=local`) and live in `k3d` (`MODE=k3d`).
  - `workflows/support-classifier.json` executes safely (`active: false`, `0` `credentials`, `0` outbound calls), matches baseline mock responses byte-for-byte, and passed live on week-1 `n8n` (`20/20` graded, `evidence/2026-12-11-verify-n8n-live-check.txt`).
- **Unproven:**
  - Live Harbourline support engineers triaging `human-queue.csv` or acting on Grafana/Jaeger alerts under real incident pressure.
  - Real external LLM provider accuracy, latency variance, rate limits, and token costs.
  - Kernel-enforced `NetworkPolicy` (proven NOT enforced on this `k3d` box due to `k3s` `ipset` kernel error in `evidence/2026-12-11-verify-netpol-probe.txt`), Alertmanager external paging, and `100+` real anonymised production support traces.

## Main blocker

The primary blocker to production adoption is **governance and calibration sign-off for real LLM providers and anonymised production traces** (paired with SRE ownership of a CNI that enforces `deploy/k8s/networkpolicies.yaml` in kernel and a defined Support Operations workflow for reviewing `human-queue.csv` items). Until real provider keys, legal/DPO sign-off, and `100+` anonymised support tickets are approved, the gate stays in mock/synthetic verification mode.

## Handover

Handover includes the full runnable repository, manifests, and playbooks:

- **CLI and core gate:** `src/cli.ts`, `src/runner.ts`, `src/security.ts`, `src/report.ts`, `src/graders/`, `src/judge/`, `src/gate/index.ts`, `src/serve.ts`, `src/telemetry/`.
- **Automation and CI:** `package.json`, `Makefile`, `scripts/ci-local.sh`, `scripts/drills/d1.sh`-`d5.sh`, `ci-example/eval-gate.yml` (inactive example; copy it to `.github/workflows/` to enable it).
- **Workflow, datasets, contracts, and baselines:** `workflows/support-classifier.json`, `datasets/golden.jsonl`, `prompts/support-classifier-v1.md`, `judge/contract.json`, `judge/rubric-support-reply-v1.md`, `baseline/baseline.json`, `baseline/baseline-k3d.json`.
- **Observability and incident runbooks:** `deploy/k8s/`, `deploy/grafana/ai-quality.json`, `deploy/values-ai-quality.yaml`, `tests/obs/o01`-`o04`, and `RUNBOOK.md`.
