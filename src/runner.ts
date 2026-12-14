import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isPlainObject, loadCases } from "./dataset.js";
import {
  DEFAULT_MAX_RUN_COST_USD,
  logDrillFault,
  type RetryPolicy,
} from "./drills.js";
import { calculateCostUsd, PRICING_NOTE } from "./pricing.js";
import { assertEndpointAllowed, assertSyntheticDataset } from "./security.js";
import {
  formatTraceparent,
  newSpanId,
  newTraceId,
  OtlpTracer,
} from "./telemetry/otlp.js";
import type { DatasetCase, RunOutputLine, RunSummary } from "./types.js";

export interface RunOptions {
  casesPath: string;
  endpoint: string;
  outDir: string;
  timeoutMs?: number;
  concurrency?: number;
  retryPolicy?: RetryPolicy;
  maxRunCostUsd?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  circuitBreakerThreshold?: number;
  headers?: Record<string, string>;
  allowPersonalData?: boolean;
  allowedHosts?: readonly string[];
  tracer?: OtlpTracer;
  traceId?: string;
  parentSpanId?: string;
  onCaseSpan?: (caseId: string, spanId: string) => void;
}

interface AttemptOutcome {
  retryable: boolean;
  ok: boolean;
  httpStatus: number | null;
  outcomeKey: string;
  output: string;
  inputTokens: number;
  outputTokens: number;
  model: string | null;
  promptHash: string | null;
  error: string | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const idx = Math.max(0, Math.ceil(p * sorted.length) - 1);
  return sorted[Math.min(idx, sorted.length - 1)];
}

function extractUsageAndModel(parsed: unknown): {
  inputTokens: number;
  outputTokens: number;
  model: string | null;
  promptHash: string | null;
} {
  let inputTokens = 0;
  let outputTokens = 0;
  let model: string | null = null;
  let promptHash: string | null = null;

  if (!isPlainObject(parsed)) {
    return { inputTokens, outputTokens, model, promptHash };
  }

  if (isPlainObject(parsed.usage)) {
    if (
      typeof parsed.usage.input_tokens === "number" &&
      Number.isFinite(parsed.usage.input_tokens)
    ) {
      inputTokens = Math.max(0, Math.trunc(parsed.usage.input_tokens));
    }
    if (
      typeof parsed.usage.output_tokens === "number" &&
      Number.isFinite(parsed.usage.output_tokens)
    ) {
      outputTokens = Math.max(0, Math.trunc(parsed.usage.output_tokens));
    }
  }

  if (typeof parsed.model === "string") {
    model = parsed.model;
  }
  if (typeof parsed.prompt_hash === "string") {
    promptHash = parsed.prompt_hash;
  }

  return { inputTokens, outputTokens, model, promptHash };
}

async function callEndpointOnce(
  endpoint: string,
  c: DatasetCase,
  timeoutMs: number,
  traceparent: string,
  extraHeaders?: Record<string, string>,
): Promise<AttemptOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        traceparent,
        ...extraHeaders,
      },
      body: JSON.stringify({
        input: c.input ?? null,
        case_id: c.id,
      }),
      signal: controller.signal,
    });

    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel().catch(() => {});
      return {
        retryable: false,
        ok: false,
        httpStatus: res.status,
        outcomeKey: "redirect_blocked",
        output: "",
        inputTokens: 0,
        outputTokens: 0,
        model: null,
        promptHash: null,
        error: `redirect_blocked: http_${res.status}`,
      };
    }

    if (!res.ok) {
      const retryable = res.status >= 500 && res.status < 600;
      let inputTokens = 0;
      let outputTokens = 0;
      let model: string | null = null;
      let promptHash: string | null = null;
      try {
        const errBody: unknown = await res.json();
        const extracted = extractUsageAndModel(errBody);
        inputTokens = extracted.inputTokens;
        outputTokens = extracted.outputTokens;
        model = extracted.model;
        promptHash = extracted.promptHash;
      } catch {
        // Ignore non-JSON error payloads
      }
      return {
        retryable,
        ok: false,
        httpStatus: res.status,
        outcomeKey: `http_${res.status}`,
        output: "",
        inputTokens,
        outputTokens,
        model,
        promptHash,
        error: `http_${res.status}`,
      };
    }

    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      return {
        retryable: false,
        ok: false,
        httpStatus: res.status,
        outcomeKey: "invalid_response",
        output: "",
        inputTokens: 0,
        outputTokens: 0,
        model: null,
        promptHash: null,
        error: "invalid_response_json",
      };
    }

    if (!isPlainObject(parsed) || typeof parsed.output !== "string") {
      return {
        retryable: false,
        ok: false,
        httpStatus: res.status,
        outcomeKey: "invalid_response",
        output: "",
        inputTokens: 0,
        outputTokens: 0,
        model: null,
        promptHash: null,
        error: "invalid_response_contract",
      };
    }

    const extracted = extractUsageAndModel(parsed);

    return {
      retryable: false,
      ok: true,
      httpStatus: res.status,
      outcomeKey: "ok",
      output: parsed.output,
      inputTokens: extracted.inputTokens,
      outputTokens: extracted.outputTokens,
      model: extracted.model,
      promptHash: extracted.promptHash,
      error: null,
    };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "AbortError";
    return {
      retryable: true,
      ok: false,
      httpStatus: null,
      outcomeKey: isTimeout ? "timeout" : "network_error",
      output: "",
      inputTokens: 0,
      outputTokens: 0,
      model: null,
      promptHash: null,
      error: isTimeout
        ? `timeout_${timeoutMs}ms`
        : `network_error: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runEval(options: RunOptions): Promise<RunSummary> {
  assertEndpointAllowed(options.endpoint, options.allowedHosts);
  const cases = await loadCases(options.casesPath);
  assertSyntheticDataset(cases, options.allowPersonalData ?? false);

  const retryPolicy: RetryPolicy = options.retryPolicy ?? "safe";
  const timeoutMs = options.timeoutMs ?? 10_000;
  const concurrency = options.concurrency ?? 2;

  if (retryPolicy === "storm") {
    logDrillFault(
      "retry_storm",
      "policy=storm; retries=6, backoff=0ms, circuit_breaker=off, budget=unbounded",
    );
  }

  const maxRetries =
    options.maxRetries ?? (retryPolicy === "storm" ? 6 : 2);
  const baseBackoffMs =
    options.baseBackoffMs ?? (retryPolicy === "storm" ? 0 : 250);
  const maxBackoffMs =
    options.maxBackoffMs ?? (retryPolicy === "storm" ? 0 : 2_000);
  const circuitBreakerThreshold =
    options.circuitBreakerThreshold ??
    (retryPolicy === "storm" ? Number.POSITIVE_INFINITY : 5);
  const maxRunCostUsd =
    options.maxRunCostUsd ??
    (retryPolicy === "storm"
      ? Number.POSITIVE_INFINITY
      : DEFAULT_MAX_RUN_COST_USD);

  const casesBytes = await readFile(options.casesPath);
  const datasetSha256 = `sha256:${createHash("sha256").update(casesBytes).digest("hex")}`;

  const startedAt = new Date();
  const startedMs = Date.now();

  const ownsTracer = !options.tracer;
  const tracer =
    options.tracer ?? new OtlpTracer({ allowedHosts: options.allowedHosts });
  const traceId = options.traceId ?? newTraceId();
  const runSpan = ownsTracer
    ? tracer.startSpan("eval.run", {
        traceId,
        attributes: {
          "eval.endpoint": options.endpoint,
          "eval.cases": cases.length,
          "eval.retry_policy": retryPolicy,
          mock: true,
        },
      })
    : null;
  const runSpanId = options.parentSpanId ?? runSpan?.spanId;

  const results = new Array<RunOutputLine>(cases.length);
  let nextIndex = 0;
  let consecutiveFailures = 0;
  let circuitOpen = false;
  let budgetExceeded = false;
  let accumulatedRunCostUsd = 0;
  let observedPromptHash: string | null = null;

  const isAtOrOverBudget = (): boolean =>
    Number.isFinite(maxRunCostUsd) &&
    Math.round(accumulatedRunCostUsd * 1e12) >= Math.round(maxRunCostUsd * 1e12);
  const isOverBudget = (): boolean =>
    Number.isFinite(maxRunCostUsd) &&
    Math.round(accumulatedRunCostUsd * 1e12) > Math.round(maxRunCostUsd * 1e12);

  let attemptsTotal = 0;
  let attemptsOk = 0;
  let attemptsError = 0;
  let retriesTotal = 0;
  const attemptsByOutcome: Record<string, number> = {};

  const recordAttemptStats = (outcome: AttemptOutcome, attemptIdx: number) => {
    attemptsTotal++;
    if (outcome.ok) {
      attemptsOk++;
    } else {
      attemptsError++;
    }
    if (attemptIdx > 0) {
      retriesTotal++;
    }
    attemptsByOutcome[outcome.outcomeKey] =
      (attemptsByOutcome[outcome.outcomeKey] ?? 0) + 1;
  };

  const runCase = async (c: DatasetCase): Promise<RunOutputLine> => {
    const caseSpan = tracer.startSpan("eval.case", {
      traceId,
      parentSpanId: runSpanId,
      attributes: {
        "eval.case_id": c.id,
        mock: true,
      },
    });
    options.onCaseSpan?.(c.id, caseSpan.spanId);

    if (budgetExceeded || isAtOrOverBudget()) {
      budgetExceeded = true;
      caseSpan.setAttribute("eval.error", "budget_exceeded");
      caseSpan.setStatus(false, "budget_exceeded");
      caseSpan.end();
      return {
        id: c.id,
        output: "",
        latency_ms: 0,
        input_tokens: 0,
        output_tokens: 0,
        cost_usd: 0,
        model: null,
        error: "budget_exceeded",
        prompt_hash: null,
        attempts: 0,
      };
    }

    if (circuitOpen) {
      caseSpan.setAttribute("eval.error", "circuit_open");
      caseSpan.setStatus(false, "circuit_open");
      caseSpan.end();
      return {
        id: c.id,
        output: "",
        latency_ms: 0,
        input_tokens: 0,
        output_tokens: 0,
        cost_usd: 0,
        model: null,
        error: "circuit_open",
        prompt_hash: null,
        attempts: 0,
      };
    }

    const caseStart = Date.now();
    let outcome: AttemptOutcome | null = null;
    let caseInputTokens = 0;
    let caseOutputTokens = 0;
    let caseCostUsd = 0;
    let caseAttempts = 0;
    let caseModel: string | null = null;
    let casePromptHash: string | null = null;
    let abortedForBudget = false;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        if (budgetExceeded || isAtOrOverBudget()) {
          budgetExceeded = true;
          abortedForBudget = true;
          break;
        }
        const rawDelay = Math.min(
          baseBackoffMs * 2 ** (attempt - 1),
          maxBackoffMs,
        );
        const delay =
          retryPolicy === "safe" && rawDelay > 0
            ? Math.round(rawDelay * (0.5 + Math.random() * 0.5))
            : rawDelay;
        if (delay > 0) {
          await sleep(delay);
        }
        if (budgetExceeded || isAtOrOverBudget()) {
          budgetExceeded = true;
          abortedForBudget = true;
          break;
        }
        if (circuitOpen) {
          caseSpan.setAttribute("eval.error", "circuit_open");
          caseSpan.setStatus(false, "circuit_open");
          caseSpan.end();
          return {
            id: c.id,
            output: "",
            latency_ms: Date.now() - caseStart,
            input_tokens: caseInputTokens,
            output_tokens: caseOutputTokens,
            cost_usd: Math.round(caseCostUsd * 1e8) / 1e8,
            model: caseModel,
            error: "circuit_open",
            prompt_hash: casePromptHash,
            attempts: caseAttempts,
          };
        }
      }

      const genSpan = tracer.startSpan("gen_ai.chat", {
        traceId,
        parentSpanId: caseSpan.spanId,
        kind: 3, // CLIENT
        attributes: {
          "eval.case_id": c.id,
          "eval.attempt": attempt + 1,
          "eval.retry_policy": retryPolicy,
          mock: true,
        },
      });
      const tp = tracer.enabled
        ? genSpan.traceparent
        : formatTraceparent(traceId, newSpanId());

      outcome = await callEndpointOnce(
        options.endpoint,
        c,
        timeoutMs,
        tp,
        options.headers,
      );
      caseAttempts++;
      recordAttemptStats(outcome, attempt);

      const attemptCost = calculateCostUsd(
        outcome.model,
        outcome.inputTokens,
        outcome.outputTokens,
      );
      caseInputTokens += outcome.inputTokens;
      caseOutputTokens += outcome.outputTokens;
      caseCostUsd += attemptCost;
      accumulatedRunCostUsd += attemptCost;
      if (isOverBudget()) {
        budgetExceeded = true;
      }

      if (outcome.model) {
        caseModel = outcome.model;
        genSpan.setAttribute("gen_ai.request.model", outcome.model);
      }
      if (outcome.promptHash) {
        casePromptHash = outcome.promptHash;
        if (!observedPromptHash) {
          observedPromptHash = outcome.promptHash;
        }
      }
      if (outcome.httpStatus !== null) {
        genSpan.setAttribute("http.response.status_code", outcome.httpStatus);
      }
      genSpan.setAttribute("gen_ai.usage.input_tokens", outcome.inputTokens);
      genSpan.setAttribute("gen_ai.usage.output_tokens", outcome.outputTokens);
      genSpan.setAttribute("eval.attempt_cost_usd", attemptCost);
      if (!outcome.ok) {
        genSpan.setStatus(false, outcome.error ?? "error");
      }
      genSpan.end();

      if (outcome.ok || !outcome.retryable) {
        break;
      }
      if (budgetExceeded || isAtOrOverBudget()) {
        budgetExceeded = true;
        abortedForBudget = true;
        break;
      }
    }

    const latencyMs = Date.now() - caseStart;
    const roundedCaseCost = Math.round(caseCostUsd * 1e8) / 1e8;

    if (outcome && outcome.ok) {
      consecutiveFailures = 0;
      caseSpan.setAttribute("eval.cost_usd", roundedCaseCost);
      caseSpan.end();
      return {
        id: c.id,
        output: outcome.output,
        latency_ms: latencyMs,
        input_tokens: caseInputTokens,
        output_tokens: caseOutputTokens,
        cost_usd: roundedCaseCost,
        model: caseModel,
        error: null,
        prompt_hash: casePromptHash,
        attempts: caseAttempts,
      };
    }

    if (abortedForBudget) {
      caseSpan.setAttribute("eval.error", "budget_exceeded");
      caseSpan.setAttribute("eval.cost_usd", roundedCaseCost);
      caseSpan.setStatus(false, "budget_exceeded");
      caseSpan.end();
      return {
        id: c.id,
        output: "",
        latency_ms: latencyMs,
        input_tokens: caseInputTokens,
        output_tokens: caseOutputTokens,
        cost_usd: roundedCaseCost,
        model: caseModel,
        error: "budget_exceeded",
        prompt_hash: casePromptHash,
        attempts: caseAttempts,
      };
    }

    consecutiveFailures++;
    if (consecutiveFailures >= circuitBreakerThreshold) {
      circuitOpen = true;
    }

    const errMsg = outcome?.error ?? "unknown_error";
    caseSpan.setAttribute("eval.error", errMsg);
    caseSpan.setAttribute("eval.cost_usd", roundedCaseCost);
    caseSpan.setStatus(false, errMsg);
    caseSpan.end();

    return {
      id: c.id,
      output: "",
      latency_ms: latencyMs,
      input_tokens: caseInputTokens,
      output_tokens: caseOutputTokens,
      cost_usd: roundedCaseCost,
      model: caseModel,
      error: errMsg,
      prompt_hash: casePromptHash,
      attempts: caseAttempts,
    };
  };

  const workerCount = Math.min(Math.max(1, concurrency), Math.max(1, cases.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= cases.length) {
        return;
      }
      results[idx] = await runCase(cases[idx]);
    }
  });

  await Promise.all(workers);

  const endedAt = new Date();
  const durationMs = Date.now() - startedMs;

  let succeeded = 0;
  let errors = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalCostUsd = 0;
  const latencies: number[] = [];

  for (const r of results) {
    if (r.error === null) {
      succeeded++;
    } else {
      errors++;
    }
    if (
      r.error !== "circuit_open" &&
      !(r.error === "budget_exceeded" && (r.attempts ?? 0) === 0)
    ) {
      latencies.push(r.latency_ms);
    }
    inputTokens += r.input_tokens;
    outputTokens += r.output_tokens;
    totalCostUsd += r.cost_usd;
  }

  latencies.sort((a, b) => a - b);

  const finalCostUsd = Math.round(totalCostUsd * 1e8) / 1e8;
  if (Number.isFinite(maxRunCostUsd) && finalCostUsd > maxRunCostUsd) {
    budgetExceeded = true;
  }

  const summary: RunSummary = {
    endpoint: options.endpoint,
    started_at: startedAt.toISOString(),
    ended_at: endedAt.toISOString(),
    duration_ms: durationMs,
    cases: results.length,
    succeeded,
    errors,
    circuit_opened: circuitOpen,
    tokens: {
      input: inputTokens,
      output: outputTokens,
      total: inputTokens + outputTokens,
    },
    cost_usd: finalCostUsd,
    pricing_note: PRICING_NOTE,
    latency_ms: {
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
    },
    dataset_sha256: datasetSha256,
    prompt_hash: observedPromptHash,
    retry_policy: retryPolicy,
    max_run_cost_usd: Number.isFinite(maxRunCostUsd) ? maxRunCostUsd : null,
    budget_exceeded: budgetExceeded,
    attempts: {
      total: attemptsTotal,
      ok: attemptsOk,
      error: attemptsError,
      retries: retriesTotal,
      by_outcome: attemptsByOutcome,
    },
  };

  await mkdir(options.outDir, { recursive: true });
  const jsonl =
    results.length === 0
      ? ""
      : `${results.map((r) => JSON.stringify(r)).join("\n")}\n`;
  await writeFile(path.join(options.outDir, "outputs.jsonl"), jsonl, "utf8");
  await writeFile(
    path.join(options.outDir, "run.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    "utf8",
  );

  if (runSpan) {
    runSpan.setAttribute("eval.succeeded", summary.succeeded);
    runSpan.setAttribute("eval.errors", summary.errors);
    runSpan.setAttribute("eval.cost_usd", summary.cost_usd);
    runSpan.setAttribute("eval.budget_exceeded", budgetExceeded);
    runSpan.end();
    await tracer.flush();
  }

  return summary;
}
