export const LATENCY_BUCKETS_SECONDS: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

function escapeLabelValue(val: string): string {
  return val
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/"/g, '\\"');
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return "";
  entries.sort(([a], [b]) => a.localeCompare(b));
  const inner = entries
    .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
    .join(",");
  return `{${inner}}`;
}

function labelKey(labels: Record<string, string>): string {
  return Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("|");
}

interface SeriesEntry {
  labels: Record<string, string>;
  value: number;
}

interface HistogramEntry {
  labels: Record<string, string>;
  bucketCounts: number[];
  sum: number;
  count: number;
}

/**
 * Hand-written Prometheus 0.0.4 text exposition registry (zero external deps).
 */
export class MetricsRegistry {
  private gauges = new Map<string, { help: string; series: Map<string, SeriesEntry> }>();
  private counters = new Map<string, { help: string; series: Map<string, SeriesEntry> }>();
  private histograms = new Map<
    string,
    { help: string; buckets: readonly number[]; series: Map<string, HistogramEntry> }
  >();

  constructor() {
    this.registerGauge("eval_pass_rate", "Latest evaluation code-grader pass rate (0..1).");
    this.registerGauge(
      "eval_baseline_pass_rate",
      "Committed baseline pass rate (0..1) used by gate check.",
    );
    this.registerCounter(
      "eval_cost_usd",
      "Cumulative mock evaluation cost in USD (synthetic rate table, $0 real spend).",
    );
    this.registerGauge(
      "eval_run_cost_usd",
      "Mock evaluation cost in USD for the latest completed run (synthetic rate table, $0 real spend).",
    );
    this.registerGauge(
      "eval_run_cost_budget_usd",
      "Configured per-run cost budget cap in mock USD.",
    );
    this.registerCounter(
      "eval_tokens_total",
      "Cumulative evaluation token count by direction (mock provider).",
    );
    this.registerHistogram(
      "eval_latency_seconds",
      "Per-case evaluation request latency in seconds.",
      LATENCY_BUCKETS_SECONDS,
    );
    this.registerCounter(
      "eval_attempts_total",
      "Cumulative provider request attempts by outcome.",
    );
    this.registerCounter(
      "eval_retries_total",
      "Cumulative provider retry attempts.",
    );
    this.registerGauge(
      "eval_circuit_state",
      "Latest runner circuit breaker state (0 = closed, 1 = open).",
    );
    this.registerCounter(
      "eval_judge_verdicts_total",
      "Cumulative LLM-judge verdicts by verdict type.",
    );
    this.registerGauge(
      "eval_judge_slot_a_win_ratio",
      "Fraction of AB/BA judge comparisons won by slot A in the latest cycle.",
    );
    this.registerGauge(
      "eval_human_queue_size",
      "Number of cases queued for human review in the latest evaluation cycle.",
    );
    this.registerGauge(
      "eval_gate_status",
      "Latest gate check status (1 = pass, 0 = fail).",
    );
    this.registerGauge(
      "eval_cycle_error",
      "Latest evaluation cycle error indicator (0 = ok, 1 = cycle failed).",
    );
    this.registerCounter(
      "eval_runs_total",
      "Cumulative evaluation suite cycles executed.",
    );
    this.registerGauge(
      "eval_drill_fault",
      "Active deliberate drill fault indicators (1 = active, 0 = safe default).",
    );
  }

  private registerGauge(name: string, help: string): void {
    this.gauges.set(name, { help, series: new Map() });
  }

  private registerCounter(name: string, help: string): void {
    this.counters.set(name, { help, series: new Map() });
  }

  private registerHistogram(
    name: string,
    help: string,
    buckets: readonly number[],
  ): void {
    this.histograms.set(name, { help, buckets, series: new Map() });
  }

  setGauge(name: string, labels: Record<string, string>, value: number): void {
    const metric = this.gauges.get(name);
    if (!metric) return;
    metric.series.set(labelKey(labels), { labels: { ...labels }, value });
  }

  incCounter(name: string, labels: Record<string, string>, amount = 1): void {
    const metric = this.counters.get(name);
    if (!metric || amount < 0) return;
    const key = labelKey(labels);
    const existing = metric.series.get(key);
    if (existing) {
      existing.value += amount;
    } else {
      metric.series.set(key, { labels: { ...labels }, value: amount });
    }
  }

  observeHistogram(
    name: string,
    labels: Record<string, string>,
    valueSeconds: number,
  ): void {
    const metric = this.histograms.get(name);
    if (!metric) return;
    const key = labelKey(labels);
    let entry = metric.series.get(key);
    if (!entry) {
      entry = {
        labels: { ...labels },
        bucketCounts: new Array<number>(metric.buckets.length).fill(0),
        sum: 0,
        count: 0,
      };
      metric.series.set(key, entry);
    }
    for (let i = 0; i < metric.buckets.length; i++) {
      if (valueSeconds <= metric.buckets[i]) {
        entry.bucketCounts[i]++;
      }
    }
    entry.sum += valueSeconds;
    entry.count++;
  }

  render(): string {
    const lines: string[] = [];

    for (const [name, metric] of this.gauges) {
      lines.push(`# HELP ${name} ${metric.help}`);
      lines.push(`# TYPE ${name} gauge`);
      for (const s of metric.series.values()) {
        lines.push(`${name}${formatLabels(s.labels)} ${s.value}`);
      }
    }

    for (const [name, metric] of this.counters) {
      lines.push(`# HELP ${name} ${metric.help}`);
      lines.push(`# TYPE ${name} counter`);
      for (const s of metric.series.values()) {
        lines.push(`${name}${formatLabels(s.labels)} ${s.value}`);
      }
    }

    for (const [name, metric] of this.histograms) {
      lines.push(`# HELP ${name} ${metric.help}`);
      lines.push(`# TYPE ${name} histogram`);
      for (const s of metric.series.values()) {
        for (let i = 0; i < metric.buckets.length; i++) {
          lines.push(
            `${name}_bucket${formatLabels({ ...s.labels, le: String(metric.buckets[i]) })} ${s.bucketCounts[i]}`,
          );
        }
        lines.push(
          `${name}_bucket${formatLabels({ ...s.labels, le: "+Inf" })} ${s.count}`,
        );
        lines.push(`${name}_sum${formatLabels(s.labels)} ${s.sum}`);
        lines.push(`${name}_count${formatLabels(s.labels)} ${s.count}`);
      }
    }

    return `${lines.join("\n")}\n`;
  }
}
