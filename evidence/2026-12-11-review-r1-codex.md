VERDICT: FIX

1. [HIGH] src/gate/index.ts:509 - Judge failures do not fail the gate; omitting `--judge` also bypasses a baseline’s judge requirements. Replacing `g15` with “Thanks for contacting support.” produced code pass rate `1`, judge `failed: 1`, zero ties/queue, and gate PASS - Require complete judge results when the baseline requires judging, and include semantic failures in the gate decision.

2. [HIGH] src/gate/index.ts:565 - Missing cases are reported but do not affect the verdict. A 19-case passing report missing `g01` returned PASS while listing `g01` as flipped - Validate report coverage, unique IDs, counts, and summary consistency against the baseline/dataset; reject incomplete reports.

3. [HIGH] src/gate/index.ts:438 - `--cases` replaces the run’s dataset hash instead of checking both. A mismatched `run.json` passed when supplied with the original golden dataset. Baseline creation has the same precedence issue at line 314 - Require all available dataset hashes to agree.

4. [HIGH] src/runner.ts:117 - The allow-list checks only the initial endpoint; `fetch` follows redirects by default, allowing a `307`/`308` to forward the POST to a forbidden host. OTLP requests at src/telemetry/otlp.ts:202 also bypass this guard - Reject redirects or validate every destination, and explicitly validate telemetry endpoints.

5. [MEDIUM] src/judge/runner.ts:199 - Generator-family enforcement uses only the first output model. Changing `g15`’s model to `mock-judge-v1` still allowed that same-family output to be judged and passed - Check every eligible output’s model family before judging it.

6. [MEDIUM] src/runner.ts:443 - The advertised hard budget can be exceeded without setting `budget_exceeded`. A one-case probe with cap `$0.000001` spent `$0.00005`, succeeded, and reported `false`; concurrent requests can overshoot further - Detect breaches after every charge, fail the gate against the configured budget, and document or enforce bounds on in-flight spend. Extend test/drills.test.ts:902 beyond checking skipped cases.

7. [MEDIUM] src/security.ts:105 - The synthetic-data guard misses ordinary phone formats such as `4158675309` and `(415)867-5309`. It also ignores object keys and case IDs, although both can leave the runner, and accepts every US `555` exchange - Normalize phone formats, restrict reserved ranges precisely, inspect the complete outbound payload, and describe the remaining heuristic limits honestly.

8. [MEDIUM] src/serve.ts:330 - Cycle errors only log a message. An injected baseline-read failure left `eval_gate_status=1` and `/healthz` returning `200`, `status: "ok"`, and `last_gate_pass: true`. Startup failures also leave the already-started mock server unclosed - Publish an error/stale state, make readiness reflect it, and close acquired resources when startup fails.

9. [MEDIUM] scripts/record-baseline.sh:93 - Only the final repeated run is graded/judged. Earlier failed runs can inflate the baseline: baseline creation accepted a first run with 20 errors and recorded `pass_rate: 1`, `p95: 400` from the combined inputs - Validate every run’s quality, coverage, and metadata before accepting it into a baseline.

10. [HIGH] gate/04-governance.md:22 - The blanket enforcement claim contradicts the maintainer’s evidence. evidence/2026-12-11-verifier-netpol-probe.txt:29 reports that k3s skipped its network-policy controller; the deny-egress probe reached Grafana. README.md:75 and DESIGN.md:90 still describe enforced isolation - Record this failed control explicitly and remove those enforcement claims until an enforcing controller and controlled allow/deny probes pass.

11. [MEDIUM] scripts/n8n-live-check.sh:35 - Cleanup suppresses both workflow-deactivation failures with `|| true`, so the script can report success while leaving the workflow published - Preserve the original exit status, report cleanup failures, return nonzero when deactivation fails, and verify the final inactive state.

12. [LOW] test/ciLocal.e2e.test.ts:39 - The functional test still depends on host scheduling meeting the committed `66 ms` latency limit. Five baseline samples and ten green reruns do not eliminate this timing assumption - Test threshold logic with controlled timings and keep environmental performance verification separate.

13. [LOW] README.md:113 - The quick-start invokes `trace-check` on `tmp-run/traces.json`, which none of its preceding commands creates. README.md:67 also references a grading evidence filename absent at review time - Add the trace capture/export steps and correct the evidence references.

Verified:

- `tsc --noEmit`, Bash syntax checks, and ShellCheck passed.
- Public grading fixtures produced the expected 12/12 and 9/12 results; the PLAN grade defaults, report fields, and exit mapping remain intact on inspection.
- Workflow export is inactive, credential-free, and its Code node matched all 20 golden mock responses in `node:vm`.
- Deployment manifests contain the stated pod hardening; baseline measurements and recorded 77-test results match their evidence.
- Legal notes are flagged for counsel; cost figures are labelled mock.
- No files were written and no sealed directories were opened. Fresh socket-based tests were unavailable (`listen EPERM`); live results above come from the maintainer’s evidence.