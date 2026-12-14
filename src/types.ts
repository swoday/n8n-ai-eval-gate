export interface JudgeCaseSpec {
  reference: string;
  key_points?: string[];
}

export interface DatasetCase {
  id: string;
  input?: unknown;
  graders: unknown[];
  judge?: JudgeCaseSpec;
}

export interface OutputRecord {
  id: string;
  hasOutput: boolean;
  output: unknown;
  model?: string | null;
}

export interface LoadedOutputs {
  byId: Map<string, OutputRecord>;
  malformedLines: number;
  order: string[];
}

export interface GraderResult {
  type: string;
  pass: boolean;
  reason: string;
}

export interface CaseResult {
  id: string;
  pass: boolean;
  graders: GraderResult[];
}

export interface GradeReport {
  results: CaseResult[];
  summary: {
    total: number;
    passed: number;
    failed: number;
    pass_rate: number;
    unknown_output_ids: string[];
    malformed_output_lines: number;
  };
}

export type MockScenario =
  | "baseline"
  | "prompt-regression"
  | "drift"
  | "outage"
  | "slow";

export interface RunOutputLine {
  id: string;
  output: string;
  latency_ms: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  model: string | null;
  error: string | null;
  prompt_hash?: string | null;
  attempts?: number;
}

export interface RunAttemptsSummary {
  total: number;
  ok: number;
  error: number;
  retries: number;
  by_outcome: Record<string, number>;
}

export interface RunSummary {
  endpoint: string;
  started_at: string;
  ended_at: string;
  duration_ms: number;
  cases: number;
  succeeded: number;
  errors: number;
  circuit_opened: boolean;
  tokens: {
    input: number;
    output: number;
    total: number;
  };
  cost_usd: number;
  pricing_note: string;
  latency_ms: {
    p50: number;
    p95: number;
  };
  dataset_sha256?: string;
  prompt_hash?: string | null;
  retry_policy?: "safe" | "storm";
  max_run_cost_usd?: number | null;
  budget_exceeded?: boolean;
  attempts?: RunAttemptsSummary;
}
