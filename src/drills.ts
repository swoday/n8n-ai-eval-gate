export type DrillFaultName =
  | "prompt_regression"
  | "judge_naive_protocol"
  | "judge_bias_mode"
  | "provider_drift"
  | "retry_storm"
  | "provider_outage"
  | "drop_subworkflow_context"
  | "allow_personal_data";

export const ALL_DRILL_FAULTS: readonly DrillFaultName[] = [
  "prompt_regression",
  "judge_naive_protocol",
  "judge_bias_mode",
  "provider_drift",
  "retry_storm",
  "provider_outage",
  "drop_subworkflow_context",
  "allow_personal_data",
];

export type JudgeProtocol = "swap" | "naive";
export const VALID_JUDGE_PROTOCOLS: readonly JudgeProtocol[] = ["swap", "naive"];

export function isValidJudgeProtocol(value: string): value is JudgeProtocol {
  return (VALID_JUDGE_PROTOCOLS as readonly string[]).includes(value);
}

export type RetryPolicy = "safe" | "storm";
export const VALID_RETRY_POLICIES: readonly RetryPolicy[] = ["safe", "storm"];

export function isValidRetryPolicy(value: string): value is RetryPolicy {
  return (VALID_RETRY_POLICIES as readonly string[]).includes(value);
}

export const DEFAULT_MAX_RUN_COST_USD = 0.01;

export function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

/**
 * Emits a loud diagnostic line whenever a deliberate drill fault switch is active.
 */
export function logDrillFault(fault: DrillFaultName, detail?: string): void {
  const suffix = detail ? ` (${detail})` : "";
  process.stderr.write(`DRILL FAULT ACTIVE: ${fault}${suffix}\n`);
}
