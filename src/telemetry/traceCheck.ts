import { InputError, isPlainObject } from "../dataset.js";

export interface TraceRootInfo {
  span_id: string;
  name: string;
  service: string;
}

export interface TraceSummary {
  trace_id: string;
  span_count: number;
  services: string[];
  roots: TraceRootInfo[];
  subworkflow_spans: number;
  linked_subworkflow_spans: number;
  orphan_subworkflow_spans: number;
  is_orphan_trace: boolean;
}

export interface TraceCheckReport {
  format: "otlp" | "jaeger";
  total_spans: number;
  trace_count: number;
  traces: TraceSummary[];
  orphan_traces: string[];
  subworkflow_total: number;
  subworkflow_linked: number;
  subworkflow_orphan: number;
  all_subworkflow_linked: boolean;
}

interface NormalizedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  service: string;
}

function extractOtlpSpans(payloads: unknown[]): NormalizedSpan[] {
  const seen = new Set<string>();
  const spans: NormalizedSpan[] = [];

  for (const payload of payloads) {
    if (!isPlainObject(payload) || !Array.isArray(payload.resourceSpans)) {
      continue;
    }
    for (const rs of payload.resourceSpans) {
      if (!isPlainObject(rs)) continue;
      let serviceName = "unknown";
      if (isPlainObject(rs.resource) && Array.isArray(rs.resource.attributes)) {
        for (const attr of rs.resource.attributes) {
          if (
            isPlainObject(attr) &&
            attr.key === "service.name" &&
            isPlainObject(attr.value) &&
            typeof attr.value.stringValue === "string"
          ) {
            serviceName = attr.value.stringValue;
            break;
          }
        }
      }
      if (!Array.isArray(rs.scopeSpans)) continue;
      for (const ss of rs.scopeSpans) {
        if (!isPlainObject(ss) || !Array.isArray(ss.spans)) continue;
        for (const sp of ss.spans) {
          if (
            !isPlainObject(sp) ||
            typeof sp.traceId !== "string" ||
            typeof sp.spanId !== "string" ||
            typeof sp.name !== "string"
          ) {
            continue;
          }
          const traceId = sp.traceId.toLowerCase();
          const spanId = sp.spanId.toLowerCase();
          const key = `${traceId}:${spanId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const parentSpanId =
            typeof sp.parentSpanId === "string" && sp.parentSpanId.trim().length > 0
              ? sp.parentSpanId.toLowerCase()
              : undefined;
          spans.push({
            traceId,
            spanId,
            parentSpanId,
            name: sp.name,
            service: serviceName,
          });
        }
      }
    }
  }

  return spans;
}

function extractJaegerSpans(payloads: unknown[]): NormalizedSpan[] {
  const seen = new Set<string>();
  const spans: NormalizedSpan[] = [];

  for (const payload of payloads) {
    if (!isPlainObject(payload) || !Array.isArray(payload.data)) {
      continue;
    }
    for (const trace of payload.data) {
      if (
        !isPlainObject(trace) ||
        typeof trace.traceID !== "string" ||
        !Array.isArray(trace.spans)
      ) {
        continue;
      }
      const processes = isPlainObject(trace.processes) ? trace.processes : {};
      const traceId = trace.traceID.toLowerCase();

      for (const sp of trace.spans) {
        if (
          !isPlainObject(sp) ||
          typeof sp.spanID !== "string" ||
          typeof sp.operationName !== "string"
        ) {
          continue;
        }
        const spanId = sp.spanID.toLowerCase();
        const key = `${traceId}:${spanId}`;
        if (seen.has(key)) continue;
        seen.add(key);

        let serviceName = "unknown";
        if (typeof sp.processID === "string" && isPlainObject(processes[sp.processID])) {
          const proc = processes[sp.processID] as Record<string, unknown>;
          if (typeof proc.serviceName === "string") {
            serviceName = proc.serviceName;
          }
        }

        let parentSpanId: string | undefined;
        if (Array.isArray(sp.references)) {
          let fallbackParent: string | undefined;
          for (const ref of sp.references) {
            if (
              !isPlainObject(ref) ||
              ref.refType !== "CHILD_OF" ||
              typeof ref.spanID !== "string" ||
              ref.spanID.trim().length === 0
            ) {
              continue;
            }
            const refTraceId =
              typeof ref.traceID === "string" ? ref.traceID.toLowerCase() : traceId;
            if (refTraceId === traceId) {
              parentSpanId = ref.spanID.toLowerCase();
              break;
            }
            if (!fallbackParent) {
              fallbackParent = ref.spanID.toLowerCase();
            }
          }
          if (!parentSpanId && fallbackParent) {
            parentSpanId = fallbackParent;
          }
        }

        spans.push({
          traceId,
          spanId,
          parentSpanId,
          name: sp.operationName,
          service: serviceName,
        });
      }
    }
  }

  return spans;
}

/**
 * Analyzes OTLP JSON or Jaeger /api/traces JSON for trace structure,
 * orphan traces, and n8n.subworkflow.classify parent linkage.
 */
export function analyzeTraces(input: unknown): TraceCheckReport {
  const items = Array.isArray(input) ? input : [input];
  const hasOtlp = items.some((x) => isPlainObject(x) && Array.isArray(x.resourceSpans));
  const hasJaeger = items.some((x) => isPlainObject(x) && Array.isArray(x.data));

  let format: "otlp" | "jaeger";
  let spans: NormalizedSpan[];
  if (hasOtlp) {
    format = "otlp";
    spans = extractOtlpSpans(items);
  } else if (hasJaeger) {
    format = "jaeger";
    spans = extractJaegerSpans(items);
  } else {
    throw new InputError(
      "Unrecognized trace JSON: expected OTLP resourceSpans or Jaeger data array",
    );
  }

  const byTrace = new Map<string, NormalizedSpan[]>();
  for (const sp of spans) {
    const list = byTrace.get(sp.traceId);
    if (list) {
      list.push(sp);
    } else {
      byTrace.set(sp.traceId, [sp]);
    }
  }

  const traces: TraceSummary[] = [];
  const orphanTraces: string[] = [];
  let subworkflowTotal = 0;
  let subworkflowLinked = 0;
  let subworkflowOrphan = 0;

  for (const [traceId, traceSpans] of byTrace.entries()) {
    const spanIds = new Set(traceSpans.map((s) => s.spanId));
    const serviceSet = new Set(traceSpans.map((s) => s.service));
    const roots: TraceRootInfo[] = [];

    let traceSubTotal = 0;
    let traceSubLinked = 0;
    let traceSubOrphan = 0;
    let missingParentInTrace = false;

    for (const sp of traceSpans) {
      const hasParentInTrace = Boolean(sp.parentSpanId && spanIds.has(sp.parentSpanId));
      if (!hasParentInTrace) {
        roots.push({
          span_id: sp.spanId,
          name: sp.name,
          service: sp.service,
        });
        if (sp.parentSpanId) {
          missingParentInTrace = true;
        }
      }

      if (sp.name === "n8n.subworkflow.classify") {
        traceSubTotal++;
        if (hasParentInTrace) {
          traceSubLinked++;
        } else {
          traceSubOrphan++;
        }
      }
    }

    const isOrphanTrace =
      roots.some((r) => r.name === "n8n.subworkflow.classify") ||
      missingParentInTrace;

    if (isOrphanTrace) {
      orphanTraces.push(traceId);
    }

    subworkflowTotal += traceSubTotal;
    subworkflowLinked += traceSubLinked;
    subworkflowOrphan += traceSubOrphan;

    traces.push({
      trace_id: traceId,
      span_count: traceSpans.length,
      services: Array.from(serviceSet).sort(),
      roots,
      subworkflow_spans: traceSubTotal,
      linked_subworkflow_spans: traceSubLinked,
      orphan_subworkflow_spans: traceSubOrphan,
      is_orphan_trace: isOrphanTrace,
    });
  }

  return {
    format,
    total_spans: spans.length,
    trace_count: traces.length,
    traces,
    orphan_traces: orphanTraces,
    subworkflow_total: subworkflowTotal,
    subworkflow_linked: subworkflowLinked,
    subworkflow_orphan: subworkflowOrphan,
    all_subworkflow_linked: subworkflowTotal > 0 && subworkflowOrphan === 0,
  };
}

export function formatTraceCheckReport(report: TraceCheckReport): string {
  const lines: string[] = [];
  lines.push(
    `Trace Check (${report.format}): traces=${report.trace_count}, total_spans=${report.total_spans}, orphan_traces=${report.orphan_traces.length}`,
  );
  lines.push(
    `Sub-workflow spans (n8n.subworkflow.classify): total=${report.subworkflow_total}, linked=${report.subworkflow_linked}, orphan=${report.subworkflow_orphan}, all_linked=${report.all_subworkflow_linked}`,
  );
  for (const t of report.traces) {
    const rootDesc = t.roots.map((r) => `${r.service}:${r.name}`).join(", ");
    lines.push(
      `  trace=${t.trace_id} spans=${t.span_count} services=[${t.services.join(",")}] roots=[${rootDesc}] sub_linked=${t.linked_subworkflow_spans}/${t.subworkflow_spans} orphan=${t.is_orphan_trace}`,
    );
  }
  return `${lines.join("\n")}\n`;
}
