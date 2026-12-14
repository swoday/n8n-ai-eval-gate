import { randomBytes } from "node:crypto";
import { assertEndpointAllowed } from "../security.js";

export type OtlpAttributeValue = string | number | boolean;

export interface SpanHandle {
  traceId: string;
  spanId: string;
  traceparent: string;
  setAttribute(key: string, value: OtlpAttributeValue): void;
  setStatus(ok: boolean, message?: string): void;
  end(): void;
}

interface RecordedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Array<{ key: string; value: Record<string, unknown> }>;
  status: { code: number; message?: string };
}

function toOtlpAttrValue(value: OtlpAttributeValue): Record<string, unknown> {
  if (typeof value === "string") {
    return { stringValue: value };
  }
  if (typeof value === "boolean") {
    return { boolValue: value };
  }
  if (Number.isInteger(value)) {
    return { intValue: String(value) };
  }
  return { doubleValue: value };
}

function nowNanoString(): string {
  return (BigInt(Date.now()) * 1_000_000n).toString();
}

export function newTraceId(): string {
  return randomBytes(16).toString("hex");
}

export function newSpanId(): string {
  return randomBytes(8).toString("hex");
}

export interface ParsedTraceparent {
  traceId: string;
  parentSpanId: string;
  flags: string;
}

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

export function parseTraceparent(
  header: string | undefined,
): ParsedTraceparent | null {
  if (!header) return null;
  const m = TRACEPARENT_RE.exec(header.trim());
  if (!m) return null;
  const traceId = m[1].toLowerCase();
  const parentSpanId = m[2].toLowerCase();
  const flags = m[3].toLowerCase();
  if (/^0+$/.test(traceId) || /^0+$/.test(parentSpanId)) {
    return null;
  }
  return { traceId, parentSpanId, flags };
}

export function formatTraceparent(traceId: string, spanId: string): string {
  return `00-${traceId}-${spanId}-01`;
}

/**
 * Minimal OTLP/HTTP JSON trace exporter (zero runtime deps).
 * Disabled when endpoint is empty/unset; export errors never break callers.
 */
export class OtlpTracer {
  readonly serviceName: string;
  readonly endpoint: string | null;
  private spans: RecordedSpan[] = [];

  constructor(options?: {
    serviceName?: string;
    endpoint?: string | null;
    allowedHosts?: readonly string[];
  }) {
    this.serviceName = options?.serviceName ?? "n8n-ai-eval-gate";
    const raw =
      options?.endpoint !== undefined
        ? options.endpoint
        : process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    const trimmed = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
    if (trimmed.length === 0) {
      this.endpoint = null;
      return;
    }
    try {
      assertEndpointAllowed(trimmed, options?.allowedHosts);
      this.endpoint = trimmed;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`OTLP TELEMETRY DISABLED (egress_blocked): ${msg}\n`);
      this.endpoint = null;
    }
  }

  get enabled(): boolean {
    return this.endpoint !== null;
  }

  startSpan(
    name: string,
    opts?: {
      traceId?: string;
      parentSpanId?: string;
      kind?: number;
      attributes?: Record<string, OtlpAttributeValue>;
    },
  ): SpanHandle {
    const traceId = opts?.traceId ?? newTraceId();
    const spanId = newSpanId();
    const startTimeUnixNano = nowNanoString();
    const attrs = new Map<string, OtlpAttributeValue>();
    if (opts?.attributes) {
      for (const [k, v] of Object.entries(opts.attributes)) {
        attrs.set(k, v);
      }
    }
    let statusCode = 1; // OK
    let statusMessage: string | undefined;
    let ended = false;

    return {
      traceId,
      spanId,
      traceparent: formatTraceparent(traceId, spanId),
      setAttribute: (key, value) => {
        attrs.set(key, value);
      },
      setStatus: (ok, message) => {
        statusCode = ok ? 1 : 2;
        statusMessage = message;
      },
      end: () => {
        if (ended) return;
        ended = true;
        const encodedAttrs = Array.from(attrs.entries()).map(([key, val]) => ({
          key,
          value: toOtlpAttrValue(val),
        }));
        const span: RecordedSpan = {
          traceId,
          spanId,
          parentSpanId: opts?.parentSpanId,
          name,
          kind: opts?.kind ?? 1,
          startTimeUnixNano,
          endTimeUnixNano: nowNanoString(),
          attributes: encodedAttrs,
          status: statusMessage
            ? { code: statusCode, message: statusMessage }
            : { code: statusCode },
        };
        if (this.enabled) {
          this.spans.push(span);
        }
      },
    };
  }

  buildPayload(spansToSend: RecordedSpan[]): Record<string, unknown> {
    return {
      resourceSpans: [
        {
          resource: {
            attributes: [
              {
                key: "service.name",
                value: { stringValue: this.serviceName },
              },
            ],
          },
          scopeSpans: [
            {
              scope: {
                name: "n8n-ai-eval-gate",
                version: "0.1.0",
              },
              spans: spansToSend,
            },
          ],
        },
      ],
    };
  }

  async flush(): Promise<void> {
    if (!this.endpoint || this.spans.length === 0) {
      this.spans = [];
      return;
    }

    const batch = this.spans;
    this.spans = [];
    const url = this.endpoint.endsWith("/v1/traces")
      ? this.endpoint
      : `${this.endpoint}/v1/traces`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    try {
      await fetch(url, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(this.buildPayload(batch)),
        signal: controller.signal,
      });
    } catch {
      // Export failures must never break evaluation runs.
    } finally {
      clearTimeout(timer);
    }
  }
}
