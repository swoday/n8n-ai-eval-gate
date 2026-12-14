# Public-copy checks (14 Dec 2026)

Run on this exact tree before the first push, with Node v24.22.3.

| Check | Command | Result | Raw output |
| --- | --- | --- | --- |
| Install | `npm ci` | exit 0 | `evidence/2026-12-14-public-npm-ci.txt` |
| Types | `npx tsc --noEmit` | exit 0 | `evidence/2026-12-14-public-typecheck.txt` |
| Lint | `npx eslint .` | exit 0 | `evidence/2026-12-14-public-lint.txt` |
| Build | `npm run build` | exit 0 | `evidence/2026-12-14-public-build.txt` |
| Tests | `npx vitest run` | exit 0, 17 files / 95 tests passed | `evidence/2026-12-14-public-npm-test.txt` |
| Publish scan | needle list + secrets/tokens/emails/absolute paths | 0 unexplained hits | `evidence/2026-12-14-public-pubcheck.txt` |

Allow-listed scan hits (with reason): `src/judge/families.ts` lines naming public Google model ids. That table is product data:
the judge refuses a judge model from the same family as the generator, so real model ids must stay in the code.

Public-copy edits made on 14 Dec (no product logic changed): neutral workflow name in `test/workflow.test.ts` (matches
`workflows/support-classifier.json`), the docs test builds its banned-word list at runtime, a test temp dir renamed to
`spawned-run`, one ESLint `no-useless-escape` fix in a test shell stub, and the case-study blurb is labelled as illustrative.


## r2: governance reviewer pre-publish must-fixes (14 Dec 2026)

Applied locally to the staged public copy. Nothing pushed. Previous stage commit d63badd was rebuilt as one amended commit so the sealed key files are in no commit.

- Removed answer-key/sealed/ (bad-cases.jsonl, cases.jsonl, expected.json, outputs.jsonl, run-key.sh) from the tree and from history. answer-key/SEALED.sha256 kept.
- Rewrote answer-key/README.md: key held privately, hashes labelled as hashes of privately held files, bundle digest kept.
- Labelled e8d8232 as a private, unpublished commit in gate/05-evals.md and DESIGN.md, with the bundle sha256 as the public anchor.
- README.md and DEFEND.md graded-run results now say "run privately on an unpublished key, not reproducible here".
- README.md title: "prove" changed to "catch". Added a "Scope and non-claims" block near the top.
- .github/workflows/eval-gate.yml: top-level permissions contents: read.
- gate/RESULT.md: scope line and "not a certification, pen test or legal opinion".
- gate/06-economics.md: plan/ file reference replaced with "internal build log, not published".
- Internal conversation IDs redacted to <internal-id> in the four blindness-audit files named by governance reviewer.

Before removal, the private key checked with sha256sum -c SEALED.sha256: 5 of 5 OK.

| Check | Command | Result | Raw output |
| --- | --- | --- | --- |
| Install | npm ci | exit 0 | evidence/2026-12-14-public-npm-ci-r2.txt |
| Types | npx tsc --noEmit | exit 0 | evidence/2026-12-14-public-typecheck-r2.txt |
| Lint | npx eslint . | exit 0 | evidence/2026-12-14-public-lint-r2.txt |
| Build | npm run build | exit 0 | evidence/2026-12-14-public-build-r2.txt |
| Tests | npx vitest run | exit 0, 17 files / 95 tests passed | evidence/2026-12-14-public-npm-test-r2.txt |
| Publish scan | plan/2026-12-14-pubcheck-public.sh | exit 0, 0 unexplained hits (2 allow-listed model-id hits in src/judge/families.ts) | evidence/2026-12-14-public-pubcheck-r2.txt |

Open for next touch: dangling evidence paths after the file renames (about 35 of 64 cited paths); README line 131 "never pushed or run remotely"; evidence/governance-review.md line 16 still cites e8d8232 without the private label; evidence/2026-12-10-blindness-audit.txt and evidence/2026-12-11-blindness-audit.txt still carry internal conversation IDs; evidence/2026-12-11-audit-claude.md line 12 describes the private deny-list file; DEFEND.md "prove" wording softening.

Note added in r3: the governance reviewer name in the r2 heading and bullet was replaced with "governance reviewer" because the publish scan flags internal agent names.


## r3: claim-pass fixes (14 Dec 2026)

Applied locally to the staged public copy. Nothing pushed. Amended into the single stage commit.

- Evidence paths: renamed old verifier-, builder-agent- and scrubbed builder prefixes in cited paths to the real file names, across README.md, DEFEND.md, DESIGN.md, RUNBOOK.md and gate/*.md. Before: 109 missing citations (33 distinct paths). After: 0.
- The build-agent evidence files (59 files) were then renamed from their internal-tool prefix to the neutral prefix "build-", and the docs updated to match, because the publish scan flags that prefix as an internal CLI name. Citing the files under the old prefix gave 30 unexplained scan hits. Dangling count stays 0. Raw build logs inside evidence/ still quote the old file names (40 distinct old names); those are recorded logs and were left as they are.
- 54.7x wording replaced with the scoped claim-pass text in the README table row, the README D4 bullet and DEFEND incident 4: one 20-case run, deliberately naive storm policy, mock rate table, 10 Dec 2026, safe run passed 3 of 20, attempts stated separately.
- README "How we'd sell it" and "Case-study blurb" replaced with "Inspect and critique".
- Status block and "Not built for" note added near the top of README.md and DEFEND.md.
- Tagline replaced with the scoped drill wording. "only requires" removed with the sales section. DEFEND bare "Yes", "proved", "continuously" and both "prove" lines scoped or softened. Harbourline marked fictional. Before-column header marked as assumed practice. n8n claims narrowed to what its documentation lists.
- Em and en dashes removed from all tracked text files.
- DESIGN.md: internal model-quota notes and model nickname removed; sealed-key lines 108, 196, 227 (and 263) say the key is held privately and unpublished.
- evidence/governance-review.md line 16 labels e8d8232 as private. Conversation IDs redacted in the 10 Dec and 11 Dec blindness audits. Deny-list description neutralised in evidence/2026-12-11-audit-claude.md. README CI note now says "not yet run on remote CI at the time of writing".
- Scan hygiene: the saved r2 scan report quoted the two allow-listed model ids, and the r2 section of this file named the governance reviewer; both tripped the publish scan once saved. The quoted ids are replaced with "[allow-listed model id]" and the name with "governance reviewer", each with a note. Scan results unchanged.

| Check | Command | Result | Raw output |
| --- | --- | --- | --- |
| Install | npm ci | exit 0 | evidence/2026-12-14-public-npm-ci-r3.txt |
| Types | npx tsc --noEmit | exit 0 | evidence/2026-12-14-public-typecheck-r3.txt |
| Lint | npx eslint . | exit 0 | evidence/2026-12-14-public-lint-r3.txt |
| Build | npm run build | exit 0 | evidence/2026-12-14-public-build-r3.txt |
| Tests | npx vitest run | exit 0, 17 files / 95 tests passed | evidence/2026-12-14-public-npm-test-r3.txt |
| Publish scan | plan/2026-12-14-pubcheck-public.sh | exit 0, 0 unexplained hits (2 allow-listed model-id hits) | evidence/2026-12-14-public-pubcheck-r3.txt |
| Dashes | em/en dash grep, tracked files | 0 hits | evidence/2026-12-14-public-dashes-r3.txt |
| Evidence paths | cited evidence/ paths outside evidence/ that do not exist | 0 | evidence/2026-12-14-public-dangling-r3.txt |

Not applied from the claim pass: its sealed-key replacement texts say the key "is now published", which is no longer true because the sealed files were removed in r2; the existing wording ("run privately on an unpublished key, not reproducible here") stays. The "Jev (TypeSafe)" mention is unchanged and waits on the repository owner. Posting counts without a denominator, and "marks OpenTelemetry tracing as Preview", were not changed.

## r4: CI workflow moved to an inactive example, before publish (14 Dec 2026)

The GitHub token cannot push files under .github/workflows/, so the workflow file was moved from .github/workflows/eval-gate.yml to ci-example/eval-gate.yml and the empty .github directory was removed. The workflow content is unchanged, including top-level permissions contents: read.

- README.md (local CI note and "Not built for" note), DESIGN.md, gate/02-engagement.md and gate/07-adoption.md now point at ci-example/eval-gate.yml and say: "The GitHub Actions workflow ships as an inactive example in ci-example/; copy it to .github/workflows/ to enable it. It was not run on GitHub at publish time."
- Makefile lint-deploy now runs yamllint on deploy and ci-example (yamllint exit 0).

| Check | Command | Result | Raw output |
| --- | --- | --- | --- |
| Install | npm ci | exit 0 | evidence/2026-12-14-public-npm-ci-r4.txt |
| Types | npx tsc --noEmit | exit 0 | evidence/2026-12-14-public-typecheck-r4.txt |
| Lint | npx eslint . | exit 0 | evidence/2026-12-14-public-lint-r4.txt |
| Build | npm run build | exit 0 | evidence/2026-12-14-public-build-r4.txt |
| Tests | npx vitest run | exit 0, 17 files / 95 tests passed | evidence/2026-12-14-public-npm-test-r4.txt |
| Publish scan | plan/2026-12-14-pubcheck-public.sh | exit 0, 0 unexplained hits (2 allow-listed model-id hits) | evidence/2026-12-14-public-pubcheck-r4.txt |
| Dashes | em/en dash grep, tracked files | 0 hits | evidence/2026-12-14-public-dashes-r4.txt |
| Evidence paths | cited evidence/ paths outside evidence/ that do not exist | 0 | evidence/2026-12-14-public-dangling-r4.txt |
| Sealed key | git rev-list --all --objects, sealed/ | 0 objects | n/a |
