VERDICT: FIX

Round-1 findings

1. PARTLY - `test/gate.test.ts:808` catches the original g15 failure and omitted-judge bypass; skipped judging still passes without `--cases` (NEW 1).
2. FIXED - Coverage, duplicate IDs, and summary counts are checked; `test/gate.test.ts:937` rejects inputs accepted previously.
3. FIXED - Available dataset hashes must agree; `test/gate.test.ts:1040` reproduces the original override probe and rejects it.
4. FIXED - Runner redirects are blocked and OTLP endpoints validated; `test/security.test.ts:381` would catch the previous forwarding behaviour.
5. FIXED - Every eligible output’s family is checked before judging; `test/judge.test.ts:649` catches the mixed-model bypass.
6. FIXED - The crossing charge sets `budget_exceeded`, and the gate checks the budget; `test/drills.test.ts:949` distinguishes the old single-case behaviour.
7. PARTLY - Original phone formats, keys, IDs, and reserved-range checks are covered by `test/security.test.ts:497`; adjacent numbers still bypass screening (NEW 5).
8. PARTLY - Baseline-read errors and startup cleanup are covered by `test/telemetry.test.ts:374`; cycle preparation failures still leave green, permanently stalled state (NEW 6).
9. PARTLY - Every recorded run is graded/judged, and errored baseline inputs are rejected; `test/gate.test.ts:1099` catches the original probe. Baseline creation still accepts semantic failures (NEW 2).
10. FIXED - NetworkPolicy is consistently disclosed as unenforced here; the maintainer’s failed probe and live kill-switch evidence are cited.
11. FIXED - Cleanup reports failures, verifies inactivity, and preserves unsuccessful exit status; `test/workflow.test.ts:199` would fail against the previous suppressed failures.
12. FIXED - Functional e2e tests use a wide temporary latency baseline. The new boundary tests exercise unchanged threshold mathematics and would also pass the old implementation.
13. FIXED - `README.md:116` supplies trace capture/export steps; the grading evidence reference exists.

NEW findings

1. [HIGH] src/gate/index.ts:479 - Required semantic evaluation can still disappear silently. With the committed baseline, a consistent judge report containing 20 `skipped_no_spec` results returns PASS when `--cases` is omitted; supplying the golden cases correctly rejects it - Persist required judge-case IDs in the baseline, or require the matching dataset whenever judging is required, and reject skipped required cases.

2. [MEDIUM] src/gate/index.ts:592 - `buildBaseline` validates judge/report consistency but accepts failed semantic evaluations. An in-memory probe created a baseline with `judge_failed: 1` and p95 `400 ms` from a coherent g15-failing report - Reject failed, tied, or queued judge evaluations before writing a baseline; test the direct CLI path as well as the recording script.

3. [MEDIUM] src/gate/index.ts:146 - Contradictory report inputs still pass validation. Confirmed PASS with a case marked `pass: true` whose grader says `pass: false`; separately, a run reporting 20 errors passes alongside a 20/20 grade report - Validate grader-to-case consistency and reject impossible run/grade error-count combinations with exit 2.

4. [MEDIUM] src/gate/index.ts:364 - Baseline consistency checks omit `pass_rate`. Changing only the committed baseline’s rate from `1` to `0`, while retaining its 20 passing map entries, lets a consistent 19/20 current evaluation PASS and list `g01` as flipped - Require baseline totals, passed counts, map entries, and pass rate to agree; reject inconsistent baselines with exit 2.

5. [MEDIUM] src/security.ts:106 - The phone regex greedily merges adjacent numbers. `4158675309 2128675309` is accepted although either number alone is blocked: normalization produces one unsupported 20-digit candidate - Identify and screen individual numbers within numeric spans; add adjacent-number and extension-format cases.

6. [MEDIUM] src/serve.ts:100 - `mkdtemp` executes after `running=true` but outside the error handler. Injecting its failure after a healthy cycle leaves `/healthz` at `200`, `last_gate_pass: true`, `eval_gate_status=1`, and `eval_cycle_error=0`; subsequent cycles are skipped permanently - Include preparation in the guarded lifecycle and reset `running` in an unconditional finally, including when cleanup fails.

7. [LOW] DEFEND.md:160 - The defence says cases execute sequentially and bounded concurrency needs adding, although the runner already defaults to concurrency 2. `DEFEND.md:187` also presents the superseded `[33,16,17,17,17]` baseline as current - Describe existing concurrency and use the post-fix `[39,16,15,15,16]` measurements, or explicitly label historical values.

Verified

- Fresh `tsc --noEmit`, Bash syntax checks, ShellCheck, and `git diff --check` passed.
- Read-only, in-memory probes reproduced the findings above and confirmed the original gate/hash/family/redirect/budget fixes. Public grading fixtures remain 12/12 and 9/12; grade defaults, report shape, and exit mapping remain intact on inspection.
- the maintainer’s post-fix evidence records 88/88 tests, CI exits 0/1, and D1-D5 passing. Full Vitest and live checks were not rerun because they write files.
- Recorded baseline, live n8n, observability, and NetworkPolicy claims match inspected evidence. Legal notes are flagged for counsel; no sales prices found.
- No confirmed secrets or real personal data found in inspected files; the credential-pattern match was an explicit fake Grafana placeholder.
- No files written; no sealed directories or sealed history opened.