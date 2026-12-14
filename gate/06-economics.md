# P6: AI Economics (Cost and Impact)

Cost per run method: average of each run
Cost per run: $0.0002219 (mock price table, src/pricing.ts)
Monthly estimate: $0.04438 (mock price table, 200 eval runs/month on 20-case golden suite; $0 real spend)
Range floor: $0.03550 (80% of monthly estimate, mock)
Range ceiling: $0.06213 (140% of monthly estimate, mock)
Y unit: per prompt/model change released

## Cost per run

All eval runs in this repository use deterministic local mocks with **`$0` real third-party LLM spend**. Token costs are computed via the synthetic mock rate table in `src/pricing.ts` (`$0.10/1M` input tokens, `$0.40/1M` output tokens):

- **Baseline run (`baseline/baseline.json`):** `$0.0002219` per `20`-case run, identical across all `5` recorded baseline runs (`evidence/2026-12-11-build-fix1-record-baseline.txt`).
- **Outage retry storm vs safe policy (`D4` live `k3d` measurement, `RUNBOOK.md`):** Under `outage` + `retry_policy=storm`, mock run cost spiked `54.7x` to `$0.0121327` (`812` attempts across `7` runs, triggering `EvalRunCostHigh`). Under `retry_policy=safe`, the `5`-failure circuit breaker and `$0.01` hard run budget bounded the worst run to `$0.0011707` (`5.3x` baseline because billed `504` responses still charge tokens).
- **Important scope note:** A real LLM provider's cost is **not measured (mock only)**.

Build-time AI coding agent token usage was logged across Days 2-4 (internal build log, not published; dollar spend not measured):

| Day / Phase | Evidence file | Input tokens | Output tokens | Thinking tokens | Cache read tokens | Total tokens |
|---|---|---:|---:|---:|---:|---:|
| Day 2 (8 Dec build) | internal usage log, not published | 117,280 | 66,279 | 23,331 | 1,013,779 | 183,559 |
| Day 3 (9 Dec build) | internal usage log, not published | 548,805 | 89,944 | 30,906 | 3,622,653 | 638,749 |
| Day 4 (10 Dec drills) | internal usage log, not published | 626,175 | 102,982 | 38,670 | 6,577,674 | 729,157 |
| Day 5 (11 Dec close-out) | `evidence/usage/2026-12-11-*.json` | Pending | Pending | Pending | Pending | Pending |
| **Measured Total (Days 2-4)** | - | **1,292,260** | **259,205** | **92,907** | **11,214,106** | **1,551,465** |

## Monthly range

- **Who would pay in production:** All production LLM API tokens (for both the support classifier/drafter and the external cross-family judge) and Kubernetes cluster compute sit on **Harbourline Support Operations / client engineering budget**.
- **Expected monthly range (`80%` to `140%` of `200` runs/month on the `20`-case golden suite, mock rate table):**
  - `80%` (`160` runs/month): `$0.03550` mock (`$0` real spend).
  - `100%` (`200` runs/month): `$0.04438` mock (`$0` real spend).
  - `140%` (`280` runs/month): `$0.06213` mock (`$0` real spend).
  - Real production spend will scale with the chosen real LLM provider's input/output token rates, dataset size (`100+` cases recommended), and CI/polling cadence, and was not measured here.
- **Scale / Hold / Fix / Kill call:** **Hold.** The mock eval gate is ready for offline CI and `k3d` demonstration, but real provider cost/latency baselining, `100+` real anonymised traces, and an enforcing `NetworkPolicy` CNI are required before live customer use.

## Value unit

- **Buyer unit:** `X / Y` = regression gate cost (or escaped support defect rate) **per prompt/model change released**.
- **Baseline efficiency:** Under mock pricing, checking one `20`-case golden run costs `$0.0002219` (`16 ms` median `p95`, `39 ms` max `p95` across `5` runs), whereas an unguarded `outage` retry storm burned `$0.0121327` (`54.7x` baseline) before `safe` caps bounded worst-case failure spend to `$0.0011707`.
