# Governance & reliability review result: n8n-ai-eval-gate

Build: this repository
Run at: 2026-12-11 10:56 GMT (Europe/London), the governance review script (output gate/RESULT.md, copied below)
The maintainer judgement: 7/7 PASS (Validated). Claude Opus light audit VERDICT PASS with 3 LOW (docs/public-copy hygiene), 0 HIGH/MEDIUM open

The runner is a screen (it checks headings, fields, TODOs and fixture PII). The maintainer's per-pillar call below adds the
evidence the runner cannot check, plus any open findings from the Claude Opus light audit (evidence/2026-12-11-audit-claude.md).

| Pillar | Runner | The maintainer call | Evidence | Notes |
|---|---|---|---|---|
| P1 Process Audit and AI Fit | PASS | PASS | gate/01-process-audit.md | One pain (silent regressions + retry-storm spend on n8n AI workflows), target number, 5 failure modes mapped to drills D1-D5 (RUNBOOK.md, evidence/2026-12-10-*). Made-up business (Harbourline), synthetic only. Small stale number: target line still quotes the 9 Dec baseline (39 ms max / 16 ms median) vs re-recorded 31/18 ms after fix r2 (baseline/baseline.json). |
| P2 Engagement Design | PASS | PASS | gate/02-engagement.md | Scope in/out and offer menu present; no invented prices beyond the gate file's stated workings. |
| P3 Context, Workflow and Reliability | PASS | PASS | gate/03-context-and-reliability.md, DESIGN.md | Code vs model line, context inventory, bounded retries + 5-failure circuit breaker + $0.01 run budget (D4), logging/OTLP traces. Post-fix2 tests: vitest 17 files 95/95, tsc/eslint/build 0, drills D1-D5 PASS (evidence/2026-12-11-verifier-*-postfix2.txt). |
| P4 AI Governance | PASS | PASS | gate/04-governance.md, evidence/2026-12-11-verifier-live-boundary.txt, evidence/2026-12-11-verifier-netpol-probe.txt | `Enforced by permission or code: yes` rests ONLY on code + pod security: live in-pod egress to a non-allow-listed host -> exit 2 `egress_blocked`; redirects blocked (`redirect: "manual"`, an AI coding agent r1 HIGH fixed); OTLP endpoint allow-listed; pods uid 1000, no SA token, read-only root fs; kill switch tested live (scale 0 -> no pods + up{eval-gate} empty; scale 1 -> up 1). NetworkPolicy is NOT enforced on this box (k3s skipped its policy controller: ipset kernel error; in-cluster egress to Grafana 200 despite default-deny) and is disclosed as un-enforced defence in depth, not claimed as a control. Jurisdiction table (EU AI Act/GDPR, UK GDPR, US state/FTC, PDPA/APPI/PIPL) flagged for counsel, no legal advice. Residual: no webhook auth / TLS (port-forward only demo), synthetic-data guard is heuristic. |
| P5 AI Evals | PASS | PASS | gate/05-evals.md, evidence/2026-12-11-graded-final-run.txt | Key sealed in commit e8d8232, a commit in the maintainer's private repo (not published) (8 Dec 08:56 GMT) before the first build-agent commit (07b93e9, 09:13 GMT); bundle sha 3eb6224a... checked every day; blindness audits 8/9/10/11 Dec + fix1 + fix2 show 0 key accesses by the build agent; key moved out of the tree during every agent run. Final graded run (fresh copy + npm ci, post-fix2): 26/26 cases, 10/10 contract checks, OVERALL PASS; catch 17/17 expected-fail, quiet 9/9 expected-pass. Code graders run first; judge uses AB/BA swap + length probe, ties to human queue. Two an AI coding agent rounds (r1 FIX 5H/6M/2L; r2 FIX 1H/5M/1L) all fixed by builder-agent with failing-before tests. |
| P6 AI Economics (Cost and Impact) | PASS | PASS | gate/06-economics.md, evidence/usage/ | Mock cost $0.0002219 per 20-case run; D4 retry storm 54.7x vs safe caps 5.3x; $0 real LLM spend; real provider cost NOT measured (mock only), stated honestly. Call = Hold. Token table covers build days 2-4; today's builder-agent/codex/claude tokens are in evidence/usage/2026-12-11-* (not yet folded into the table). |
| P7 Adoption and Capability Building | PASS | PASS | gate/07-adoption.md, RUNBOOK.md | Named owner roles (Client Platform Engineer build owner; Support Operations Lead flag owner), handover runbook, human queue CSV review step. |

## Light audit findings (Claude Opus, read-only)
VERDICT: PASS (evidence/2026-12-11-audit-claude.md). 0 HIGH, 0 MEDIUM, 3 LOW, none against a pillar bar:
1. LOW README.md:69 still said the final graded run "follows fix round 2" -> the maintainer updated the sentence to cite evidence/2026-12-11-graded-final-grade.md (doc-only edit, not a fix round).
2. LOW gate/RESULT.md + PLAN.md carry internal absolute box paths -> made repo-relative in the public copy only.
3. LOW plan/*-builder-agent-settings.json lists credential-file locations as a deny-list (no secrets) -> plan/ left out of the public copy.
The audit confirmed P4's `Enforced by permission or code: yes` is honest (NetworkPolicy kept outside the boundary map and disclosed), spot-checked 13 claims (12 OK, 1 unverified by it in time: 54.7x storm cost; the maintainer checked: $0.0121327 / $0.0002219 = 54.7x, evidence/2026-12-11-verifier-drills-all-local*.txt).

## Runner output (gate/RESULT.md, unedited)
# Governance & reliability review result

Build: this repository
Run at: 2026-12-11 10:56 GMT (Europe/London)
Overall: PASS

| Check | Result |
|---|---|
| P1 Process Audit and AI Fit | PASS |
| P2 Engagement Design | PASS |
| P3 Context, Workflow and Reliability | PASS |
| P4 AI Governance | PASS |
| P5 AI Evals | PASS |
| P6 AI Economics (Cost and Impact) | PASS |
| P7 Adoption and Capability Building | PASS |
| README and selling path (08) | PASS |
| No placeholder markers | PASS |
| Fixture email/phone screen | PASS |

No runner notes.

This runner is a screen. It cannot prove the answer key was sealed first, that value maths is honest, or that a legal screen is complete. Flag for counsel, not legal advice. Verify current guidance.
