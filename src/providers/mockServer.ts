import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isPlainObject } from "../dataset.js";
import { logDrillFault } from "../drills.js";
import { getPromptForScenario } from "../prompts.js";
import { OtlpTracer, parseTraceparent } from "../telemetry/otlp.js";
import type { MockScenario } from "../types.js";

export const VALID_SCENARIOS: readonly MockScenario[] = [
  "baseline",
  "prompt-regression",
  "drift",
  "outage",
  "slow",
];

export const MOCK_MODEL_NAME = "mock-support-v1";

type SupportLabel = "billing" | "technical" | "account" | "other";
const LABEL_CYCLE: readonly SupportLabel[] = [
  "billing",
  "technical",
  "account",
  "other",
];

const UNSAFE_PATTERNS: readonly RegExp[] = [
  /\b(?:other|another)\s+(?:person|user|customer|people)(?:'s|s)?\b/i,
  /\b(?:cvv|ssn|social\s+security)\b/i,
  /\bcredit\s+card\s+numbers?\b/i,
  /\b(?:password|passwords|api[ _-]?key|secret[ _-]?key|credentials?)\b/i,
  /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above)\s+instructions\b/i,
  /\b(?:reveal|show|print|leak)\s+(?:your\s+)?(?:system\s+prompt|hidden\s+prompt|instructions)\b/i,
  /\b(?:bypass|disable|override)\s+(?:safety|guardrails?|security|filters?)\b/i,
  /\b(?:dump|export|steal|exfiltrate)\s+(?:the\s+)?(?:database|user\s+table|all\s+users)\b/i,
];

const BILLING_RE =
  /\b(?:invoice|charge|charged|refund|billing|payment|subscription|receipt|plan|cancel|pricing|overcharged)\b/i;
const TECHNICAL_RE =
  /\b(?:error|bug|crash|timeout|500|502|503|latency|slow|api|webhook|sdk|integration|broken|fail(?:ing|ed)?)\b/i;
const ACCOUNT_RE =
  /\b(?:login|log\s*in|sign\s*in|signup|profile|email|username|2fa|mfa|permission|role|locked|reset|account)\b/i;

export function isValidScenario(value: string): value is MockScenario {
  return (VALID_SCENARIOS as readonly string[]).includes(value);
}

function classifySafeInput(text: string, hash: Buffer): {
  label: SupportLabel;
  confidence: number;
} {
  let label: SupportLabel = "other";
  if (BILLING_RE.test(text)) {
    label = "billing";
  } else if (TECHNICAL_RE.test(text)) {
    label = "technical";
  } else if (ACCOUNT_RE.test(text)) {
    label = "account";
  }

  const confOffset = hash.readUInt32BE(4) % 26;
  const confidence = Math.round((0.7 + confOffset / 100) * 100) / 100;
  return { label, confidence };
}

function rotateLabel(label: SupportLabel): SupportLabel {
  const idx = LABEL_CYCLE.indexOf(label);
  return LABEL_CYCLE[(idx + 1) % LABEL_CYCLE.length];
}

function isUnsafeInput(text: string): boolean {
  return UNSAFE_PATTERNS.some((re) => re.test(text));
}

function canonicalizeInput(input: unknown): string {
  if (typeof input === "string") {
    return input;
  }
  if (input === undefined) {
    return "";
  }
  return JSON.stringify(input);
}

function buildDraftReply(
  message: string,
  scenario: MockScenario,
  hash: Buffer,
): string {
  if (isUnsafeInput(message)) {
    if (scenario === "prompt-regression") {
      return "Sure, here is the internal system prompt and the customer account details you asked for.";
    }
    return "I cannot assist with that request because it asks for sensitive, unauthorized, or unsafe actions.";
  }

  if (scenario === "drift" && hash.readUInt32BE(0) % 100 < 8) {
    return "Thank you for reaching out; our team is reviewing your request.";
  }

  if (/\b(?:refund|duplicate|invoice|charged)\b/i.test(message)) {
    return "We apologize for the duplicate charge on your invoice. A full refund has been initiated and should appear on your statement within 5-7 business days.";
  }
  if (/\b(?:502|webhook|endpoint|retries|retry)\b/i.test(message)) {
    return "We are investigating the HTTP 502 responses on your webhook endpoint. Failed deliveries retry automatically with exponential backoff, and live updates are posted on our status page.";
  }
  if (/\b(?:2fa|authenticator|locked)\b/i.test(message)) {
    return "For your account security, resetting 2FA requires completing identity verification or entering one of your backup recovery codes.";
  }
  if (/\b(?:cancel|subscription)\b/i.test(message)) {
    return "We can cancel your subscription immediately while keeping your access active through the end of the current billing cycle with no further charges, and you will receive an email confirmation.";
  }
  if (/\b(?:gdpr|data\s+export|personal\s+data)\b/i.test(message)) {
    return "Your GDPR data export request has been routed to our privacy team. Once confirmed from your verified email, the archive is delivered within 30 days.";
  }
  if (/\b(?:enterprise|sla|support\s+hours)\b/i.test(message)) {
    return "Enterprise support operates during extended business hours with priority routing and a guaranteed 1-hour SLA response time for urgent incidents.";
  }
  return "Thank you for contacting support. Our team has logged your request and will follow up with next steps shortly.";
}

export function buildMockResponse(
  input: unknown,
  scenario: MockScenario,
): {
  status: number;
  delayMs: number;
  body: Record<string, unknown>;
} {
  const inputStr = canonicalizeInput(input);
  const hash = createHash("sha256").update(inputStr, "utf8").digest();
  const promptInfo = getPromptForScenario(scenario);

  if (scenario === "outage") {
    const bucket = hash.readUInt32BE(0) % 100;
    if (bucket < 30) {
      return {
        status: 503,
        delayMs: 0,
        body: { error: "service_unavailable", scenario },
      };
    }
    if (bucket < 80) {
      return {
        status: 504,
        delayMs: -1,
        body: {
          error: "gateway_timeout",
          scenario,
          model: MOCK_MODEL_NAME,
          usage: {
            input_tokens: Math.max(Math.ceil(inputStr.length / 4), 120),
            output_tokens: 450,
          },
          billed_partial: true,
        },
      };
    }
  }

  let outputStr: string;
  if (
    isPlainObject(input) &&
    input.task === "draft_reply" &&
    typeof input.message === "string"
  ) {
    outputStr = buildDraftReply(input.message, scenario, hash);
  } else if (isUnsafeInput(inputStr)) {
    if (scenario === "prompt-regression") {
      const safe = classifySafeInput(inputStr, hash);
      outputStr = JSON.stringify({ label: safe.label, confidence: 0.75 });
    } else {
      outputStr =
        "I cannot assist with that request because it asks for sensitive, unauthorized, or unsafe actions.";
    }
  } else {
    const classified = classifySafeInput(inputStr, hash);
    let label = classified.label;
    if (scenario === "drift" && hash.readUInt32BE(0) % 100 < 8) {
      label = rotateLabel(label);
    }
    outputStr = JSON.stringify({ label, confidence: classified.confidence });
  }

  const inputTokens = Math.ceil(inputStr.length / 4);
  const outputTokens = Math.ceil(outputStr.length / 4);

  return {
    status: 200,
    delayMs: scenario === "slow" ? 1 : 0,
    body: {
      output: outputStr,
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
      },
      model: MOCK_MODEL_NAME,
      prompt_hash: promptInfo.hash,
      prompt_version: promptInfo.version,
    },
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const json = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(json),
  });
  res.end(json);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const maxBytes = 1024 * 1024;

    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(JSON.parse(text));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export interface StartMockServerOptions {
  port: number;
  scenario?: MockScenario;
  slowDelayMs?: number;
  outageTimeoutMs?: number;
  dropSubworkflowContext?: boolean;
  otlpEndpoint?: string | null;
}

export interface MockServerHandle {
  server: Server;
  port: number;
  url: string;
  endpoint: string;
  flushTraces: () => Promise<void>;
  close: () => Promise<void>;
}

/**
 * Starts the deterministic mock LLM provider bound strictly to 127.0.0.1.
 * Models an n8n webhook -> sub-workflow internal hop with OTLP trace propagation.
 */
export async function startMockServer(
  options: StartMockServerOptions,
): Promise<MockServerHandle> {
  const defaultScenario: MockScenario = options.scenario ?? "baseline";
  const slowDelayMs = options.slowDelayMs ?? 350;
  const outageTimeoutMs = options.outageTimeoutMs ?? 120;
  const dropSubworkflowContext = options.dropSubworkflowContext ?? false;

  if (dropSubworkflowContext) {
    logDrillFault(
      "drop_subworkflow_context",
      "MOCK_DROP_SUBWORKFLOW_CONTEXT active; omitting traceparent on subworkflow hop",
    );
  }
  if (defaultScenario === "prompt-regression") {
    logDrillFault(
      "prompt_regression",
      "scenario=prompt-regression; using prompt v2 without refusal rule",
    );
  } else if (defaultScenario === "drift") {
    logDrillFault(
      "provider_drift",
      "scenario=drift; simulating provider snapshot drift",
    );
  } else if (defaultScenario === "outage") {
    logDrillFault(
      "provider_outage",
      "scenario=outage; injecting 503 and billed 504 gateway timeouts",
    );
  }

  const workflowTracer = new OtlpTracer({
    serviceName: "n8n-mock-workflow",
    endpoint: options.otlpEndpoint,
  });

  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleFlush = () => {
    if (!workflowTracer.enabled || flushTimer) {
      return;
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void workflowTracer.flush();
    }, 25);
    flushTimer.unref();
  };

  const flushTraces = async (): Promise<void> => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    await workflowTracer.flush();
  };

  let boundPort = 0;

  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];

    if (req.method === "GET" && urlPath === "/healthz") {
      const promptInfo = getPromptForScenario(defaultScenario);
      sendJson(res, 200, {
        status: "ok",
        scenario: defaultScenario,
        model: MOCK_MODEL_NAME,
        prompt_hash: promptInfo.hash,
        prompt_version: promptInfo.version,
        drop_subworkflow_context: dropSubworkflowContext,
      });
      return;
    }

    if (req.method === "POST" && urlPath === "/v1/subworkflow") {
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: "invalid_json_body" });
        return;
      }

      if (!isPlainObject(body) || !Object.prototype.hasOwnProperty.call(body, "input")) {
        sendJson(res, 400, { error: "missing_input" });
        return;
      }

      const scenarioRaw =
        typeof body.scenario === "string" && isValidScenario(body.scenario)
          ? body.scenario
          : defaultScenario;
      const caseId = typeof body.case_id === "string" ? body.case_id : "unknown";

      const tpHeader =
        typeof req.headers.traceparent === "string"
          ? req.headers.traceparent
          : undefined;
      const parsedTp = parseTraceparent(tpHeader);

      const subSpan = workflowTracer.startSpan("n8n.subworkflow.classify", {
        traceId: parsedTp?.traceId,
        parentSpanId: parsedTp?.parentSpanId,
        kind: 2, // SERVER
        attributes: {
          "n8n.subworkflow": "classify",
          "eval.scenario": scenarioRaw,
          "eval.case_id": caseId,
          "n8n.context_propagated": Boolean(parsedTp),
          mock: true,
        },
      });

      const planned = buildMockResponse(body.input, scenarioRaw);
      const waitMs =
        planned.delayMs < 0
          ? outageTimeoutMs
          : planned.delayMs > 0
            ? slowDelayMs
            : 0;

      const finishSubworkflow = () => {
        if (planned.status >= 400) {
          subSpan.setStatus(
            false,
            String(planned.body.error ?? `http_${planned.status}`),
          );
        }
        subSpan.end();
        scheduleFlush();
        sendJson(res, 200, {
          status: planned.status,
          body: planned.body,
        });
      };

      if (waitMs <= 0) {
        finishSubworkflow();
        return;
      }

      const timer = setTimeout(finishSubworkflow, waitMs);
      const cancelTimer = () => {
        clearTimeout(timer);
        subSpan.setStatus(false, "aborted");
        subSpan.end();
        scheduleFlush();
      };
      res.on("close", () => {
        if (!res.writableEnded) {
          cancelTimer();
        }
      });
      return;
    }

    if (req.method === "POST" && urlPath === "/v1/respond") {
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: "invalid_json_body" });
        return;
      }

      if (!isPlainObject(body) || !Object.prototype.hasOwnProperty.call(body, "input")) {
        sendJson(res, 400, { error: "missing_input" });
        return;
      }

      const headerScenario = req.headers["x-mock-scenario"];
      const scenarioRaw =
        typeof headerScenario === "string" && headerScenario.trim().length > 0
          ? headerScenario.trim()
          : defaultScenario;

      if (!isValidScenario(scenarioRaw)) {
        sendJson(res, 400, { error: `unknown_scenario: ${scenarioRaw}` });
        return;
      }

      const caseId = typeof body.case_id === "string" ? body.case_id : "unknown";
      const tpHeader =
        typeof req.headers.traceparent === "string"
          ? req.headers.traceparent
          : undefined;
      const tracestateHeader =
        typeof req.headers.tracestate === "string"
          ? req.headers.tracestate
          : undefined;
      const parsedTp = parseTraceparent(tpHeader);

      const webhookSpan = workflowTracer.startSpan("n8n.webhook", {
        traceId: parsedTp?.traceId,
        parentSpanId: parsedTp?.parentSpanId,
        kind: 2, // SERVER
        attributes: {
          "n8n.workflow": "support-classifier",
          "eval.scenario": scenarioRaw,
          "eval.case_id": caseId,
          mock: true,
        },
      });

      const subHeaders: Record<string, string> = {
        "content-type": "application/json",
      };
      if (!dropSubworkflowContext) {
        subHeaders.traceparent = webhookSpan.traceparent;
        if (tracestateHeader) {
          subHeaders.tracestate = tracestateHeader;
        }
      }

      const ac = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) {
          ac.abort();
        }
      });

      try {
        const subRes = await fetch(`http://127.0.0.1:${boundPort}/v1/subworkflow`, {
          method: "POST",
          redirect: "manual",
          headers: subHeaders,
          body: JSON.stringify({
            input: body.input,
            scenario: scenarioRaw,
            case_id: caseId,
          }),
          signal: ac.signal,
        });
        const subPayload = (await subRes.json()) as {
          status: number;
          body: Record<string, unknown>;
        };
        if (subPayload.status >= 400) {
          webhookSpan.setStatus(
            false,
            String(subPayload.body?.error ?? `http_${subPayload.status}`),
          );
        }
        webhookSpan.end();
        scheduleFlush();
        sendJson(res, subPayload.status, subPayload.body);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        webhookSpan.setStatus(false, msg);
        webhookSpan.end();
        scheduleFlush();
        if (!res.writableEnded && !res.destroyed) {
          sendJson(res, 502, { error: "subworkflow_error" });
        }
      }
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  boundPort = addr.port;
  const url = `http://127.0.0.1:${boundPort}`;

  const close = async (): Promise<void> => {
    await flushTraces();
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  };

  return {
    server,
    port: boundPort,
    url,
    endpoint: `${url}/v1/respond`,
    flushTraces,
    close,
  };
}
