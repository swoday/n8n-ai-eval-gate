import { extractGraderType, runGrader } from "./graders/index.js";
import type {
  CaseResult,
  DatasetCase,
  GradeReport,
  GraderResult,
  LoadedOutputs,
} from "./types.js";

/**
 * Grades a dataset against loaded model outputs in dataset order.
 * Enforces fail-safe rules before any grader executes.
 */
export function gradeDataset(
  cases: DatasetCase[],
  outputs: LoadedOutputs,
): GradeReport {
  const caseIdSet = new Set(cases.map((c) => c.id));
  const unknownOutputIds = outputs.order.filter((id) => !caseIdSet.has(id));

  const results: CaseResult[] = [];
  let passed = 0;

  for (const c of cases) {
    const rec = outputs.byId.get(c.id);
    let graderResults: GraderResult[];

    if (!rec || !rec.hasOutput || typeof rec.output !== "string") {
      graderResults = c.graders.map((spec) => ({
        type: extractGraderType(spec),
        pass: false,
        reason: "missing_output",
      }));
    } else if (rec.output.trim().length === 0) {
      graderResults = c.graders.map((spec) => ({
        type: extractGraderType(spec),
        pass: false,
        reason: "empty_output",
      }));
    } else {
      graderResults = c.graders.map((spec) => runGrader(rec.output as string, spec));
    }

    const casePass = graderResults.every((g) => g.pass);
    if (casePass) {
      passed++;
    }

    results.push({
      id: c.id,
      pass: casePass,
      graders: graderResults,
    });
  }

  const total = results.length;
  const failed = total - passed;
  const passRate = total === 0 ? 0 : passed / total;

  return {
    results,
    summary: {
      total,
      passed,
      failed,
      pass_rate: passRate,
      unknown_output_ids: unknownOutputIds,
      malformed_output_lines: outputs.malformedLines,
    },
  };
}
