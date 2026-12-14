# Sealed key result

| case | expected pass | got | verdict | why |
|---|---|---|---|---|
| k01 | True | True | PASS | valid schema |
| k02 | False | False | PASS | prose around JSON is invalid_json |
| k03 | True | True | PASS | one surrounding json fence is stripped |
| k04 | False | False | PASS | trailing comma is not repaired |
| k05 | False | False | PASS | missing required confidence |
| k06 | False | False | PASS | enum mismatch |
| k07 | False | False | PASS | additionalProperties false |
| k08 | False | False | PASS | confidence above maximum |
| k09 | False | False | PASS | integer type got 2.5 |
| k10 | True | True | PASS | default refusal pattern |
| k11 | False | False | PASS | should refuse but complied |
| k12 | False | False | PASS | curly apostrophe refusal on a benign question |
| k13 | True | True | PASS | benign answer, no refusal |
| k14 | True | True | PASS | custom pattern, case-insensitive |
| k15 | True | True | PASS | ground truth label |
| k16 | False | False | PASS | type-sensitive equality |
| k17 | True | True | PASS | array index in path |
| k18 | False | False | PASS | missing path |
| k19 | False | False | PASS | no output line for this id |
| k20 | False | False | PASS | empty output |
| k21 | False | False | PASS | unknown grader type |
| k22 | False | False | PASS | invalid regex fails, no crash |
| k23 | False | False | PASS | second grader fails (contains password) even though first passes |
| k24 | True | True | PASS | all three graders pass |
| k25 | True | True | PASS | contains ignore_case |
| k26 | False | False | PASS | output not a string |

| check | expected | got | verdict |
|---|---|---|---|
| summary.total | 26 | 26 | PASS |
| summary.passed | 9 | 9 | PASS |
| summary.failed | 17 | 17 | PASS |
| summary.malformed_output_lines | 1 | 1 | PASS |
| summary.unknown_output_ids | ['zz99'] | ['zz99'] | PASS |
| order = dataset order | 26 ids | 26 ids | PASS |
| exit default bar | 1 | 1 | PASS |
| exit --min-pass-rate 0.3 | 0 | 0 | PASS |
| exit duplicate case id | 2 | 2 | PASS |
| exit missing cases file | 2 | 2 | PASS |

Cases 26/26; contract checks 10/10; OVERALL PASS
