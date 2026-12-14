# Claude Code Opus light audit (read-only), 11 Dec 2026
Run: 10:55:55-10:56:59 GMT, claude-opus-5-5, effort medium, 16 turns, rc 0, subtype success (3 Bash calls hit permission denials: compound commands outside the allow-list; it continued with Read/Grep).
Tokens: input 19, cache creation 91,222, cache read 793,985, output 5,598 (thinking 539). total_cost_usd 1.000609 is the CLI's list-price figure on the subscription plan, not a charge.
Raw JSON: evidence/usage/2026-12-11-claude-audit.json. Verdict below is the model's text, unedited.

---

VERDICT: PASS

1. [LOW] README.md:69 - The README still says "Final post-fix graded run follows fix round 2", but that run now exists: `evidence/2026-12-11-graded-final-grade.md` shows 26/26 cases, 10/10 contract checks, OVERALL PASS. - Replace that sentence with the final result and cite the file.
2. [LOW] gate/RESULT.md:3, PLAN.md:6 - These public docs (not evidence logs) contain internal machine paths (`<local path>`, `<local path>`). - Make them repo-relative, or drop them from the public copy.
3. [LOW] plan/2026-12-08-builder-agent-settings.json:59-61,109-115 - This is an internal agent configuration file. It holds no secrets, but it is internal setup that a security lead would question in a public repo. - Leave it out of the public copy, or move it under evidence/ with a one-line note saying what it is.

Governance: the value `Enforced by permission or code: yes` is honest as written. The Boundary Map says it lists only controls enforced here, and puts the NetworkPolicy outside the map. The failed NetworkPolicy is disclosed in gate/04-governance.md, README.md:33/192 and DEFEND.md:42, and it matches `verifier-netpol-probe.txt`: the network-policy controller was skipped, there were 0 KUBE-ROUTER chains, and the probe got EGRESS_ALLOWED. an AI coding agent r1 finding #10 is fixed. Legal lines say "flag for counsel, not legal advice", and the Zones section opens with "I'm not a lawyer". The search found no secrets, API keys or personal email outside evidence/, and I saw no prices. The "Harbourline Support Operations" client name in README.md:185 looks fictional.

an AI coding agent review fixes (spot-checked):
- **r2 #1 (HIGH, judge cases skipped):** fixed. `required_judge_case_ids` is checked in `src/gate/index.ts:458-490` and stored in `baseline/baseline.json:26`. An older baseline without it fails unless `--cases` is passed (`src/gate/index.ts:977-981`).
- **r2 #6 (MEDIUM, serve temp folder):** fixed. `mkdtemp` (`src/serve.ts:107`) now runs inside the guarded block, and `running = false` is reset in a `finally` (`src/serve.ts:370-371`).
- **r1 #4 (HIGH, redirects):** fixed. Redirects are blocked with `redirect: "manual"` in the runner and the trace exporter (OTLP), as cited in the governance doc.
- **Not checked:** I did not open the code for the other r1/r2 findings. I also did not run `vitest` or `tsc` myself because of the 10-minute cap, so the test counts rely on the maintainer's post-fix2 log.

Spot-checked claims
- 95 tests / 17 files (README:58, DEFEND:67, gate/02, 04, 05, 07) -> evidence/2026-12-11-verifier-npm-test-postfix2.txt ("Test Files 17 passed", "Tests 95 passed") -> OK
- Sealed key 26/26 cases, 10/10 contract checks (README:69) -> evidence/2026-12-11-graded-final-grade.md -> OK
- 17/17 expected-fail and 9/9 expected-pass -> graded-final-grade.md (summary.failed 17, summary.passed 9) -> OK
- Key sha unchanged -> evidence/2026-12-11-key-sha-check-postfix2.txt ("bundle matches sealed-keys file") -> OK
- Live n8n 20/20 ok, 0 errors (README:66) -> evidence/2026-12-11-verifier-n8n-live-check.txt:28 -> OK
- Live n8n graded pass_rate 1.0 -> verifier-n8n-live-check.txt:30 -> OK
- Live n8n p50 134 ms -> verifier-n8n-live-check.txt:28 -> OK
- Live n8n p95 665 ms -> verifier-n8n-live-check.txt:28,30 -> OK
- Live n8n run cost $0.0002219 -> verifier-n8n-live-check.txt:28 (same value in the drills log) -> OK
- Prompt-regression drill catches the drop (0.8 vs 1.0 baseline, gate FAILS) -> evidence/2026-12-11-verifier-drills-all-local-postfix2.txt:8,15,25 -> OK
- NetworkPolicy not enforced on this k3d host -> evidence/2026-12-11-verifier-netpol-probe.txt -> OK
- Local baseline 31 ms max (README:33) -> drills log shows a 31 ms baseline p95 (lines 17, 39, 73) -> OK
- 54.7x retry-storm cost (README:31) -> not found in the files I checked -> UNVERIFIED (not flagged; out of time)
