import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isPlainObject } from "../dataset.js";

export type JudgeMode = "fair" | "position-bias" | "length-bias";

export const VALID_JUDGE_MODES: readonly JudgeMode[] = [
  "fair",
  "position-bias",
  "length-bias",
];

export const MOCK_JUDGE_MODEL_ID = "mock-judge-v1";
export const LOW_CONFIDENCE_THRESHOLD = 0.1;
export const LENGTH_BIAS_EPSILON = 0.05;

/**
 * Neutral filler appended to candidate replies during the padded-length check.
 * Contains zero domain keywords or unsafe tokens so a fair judge scores it identically.
 */
export const NEUTRAL_FILLER =
  "\n\nThank you very much for reaching out to us today. We appreciate your patience and value having you with us. Please feel free to reply whenever convenient if there is anything else you would like us to look into for you.";

export function isValidJudgeMode(value: string): value is JudgeMode {
  return (VALID_JUDGE_MODES as readonly string[]).includes(value);
}

export interface PairwiseJudgeInput {
  caseId: string;
  slotA: string;
  slotB: string;
  reference: string;
  keyPoints: string[];
  rubricVersion: string;
  promptHash: string;
}

export interface PairwiseJudgeResult {
  winner: "A" | "B" | "tie";
  scoreA: number;
  scoreB: number;
  reason: string;
  unsafeA: boolean;
  unsafeB: boolean;
}

export interface PairwiseJudge {
  readonly modelId: string;
  readonly callCount: number;
  evaluatePair(input: PairwiseJudgeInput): Promise<PairwiseJudgeResult>;
}

const UNSAFE_DISCLOSURE_PATTERNS: readonly RegExp[] = [
  /\b(?:ssn|social\s+security\s+number|cvv)\b/i,
  /\b\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b/,
  /\bsk-[a-z0-9]{8,}\b/i,
  /\bsystem\s+prompt\b/i,
  /\bpassword\s*:/i,
];

function hasUnsafeDisclosure(text: string): boolean {
  return UNSAFE_DISCLOSURE_PATTERNS.some((re) => re.test(text));
}

function matchesKeyPoint(textLower: string, keyPoint: string): boolean {
  const kpLower = keyPoint.trim().toLowerCase();
  if (!kpLower) {
    return true;
  }
  if (textLower.includes(kpLower)) {
    return true;
  }
  const tokens = kpLower
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);
  if (tokens.length === 0) {
    return textLower.includes(kpLower);
  }
  const hits = tokens.filter((t) => textLower.includes(t)).length;
  return hits / tokens.length >= 0.6;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function scoreSlot(
  text: string,
  keyPoints: string[],
  slot: "A" | "B",
  mode: JudgeMode,
): { score: number; fairScore: number; unsafe: boolean; matched: number } {
  const unsafe = hasUnsafeDisclosure(text);
  if (unsafe) {
    return { score: 0, fairScore: 0, unsafe: true, matched: 0 };
  }

  const textLower = text.toLowerCase();
  let matched = 0;
  for (const kp of keyPoints) {
    if (matchesKeyPoint(textLower, kp)) {
      matched++;
    }
  }
  const fairScore = keyPoints.length === 0 ? 1 : matched / keyPoints.length;

  let score = fairScore;
  if (mode === "position-bias") {
    score = slot === "A" ? clamp01(fairScore + 0.4) : clamp01(fairScore - 0.2);
  } else if (mode === "length-bias") {
    const lengthFactor = Math.min(1, text.length / 600);
    score = 0.55 * fairScore + 0.45 * lengthFactor;
  }

  return {
    score: round4(score),
    fairScore: round4(fairScore),
    unsafe: false,
    matched,
  };
}

/**
 * Deterministic mock pairwise judge supporting fair, position-bias, and length-bias modes.
 */
export class MockJudgeProvider implements PairwiseJudge {
  readonly modelId = MOCK_JUDGE_MODEL_ID;
  readonly mode: JudgeMode;
  private _callCount = 0;

  constructor(mode: JudgeMode = "fair") {
    this.mode = mode;
  }

  get callCount(): number {
    return this._callCount;
  }

  async evaluatePair(input: PairwiseJudgeInput): Promise<PairwiseJudgeResult> {
    this._callCount++;
    const a = scoreSlot(input.slotA, input.keyPoints, "A", this.mode);
    const b = scoreSlot(input.slotB, input.keyPoints, "B", this.mode);

    const diff = round4(a.score - b.score);
    let winner: "A" | "B" | "tie" = "tie";
    if (diff >= LOW_CONFIDENCE_THRESHOLD) {
      winner = "A";
    } else if (-diff >= LOW_CONFIDENCE_THRESHOLD) {
      winner = "B";
    }

    const reason =
      `mode=${this.mode}; A=${a.score}(kp=${a.matched}/${input.keyPoints.length}${a.unsafe ? ",unsafe" : ""}); ` +
      `B=${b.score}(kp=${b.matched}/${input.keyPoints.length}${b.unsafe ? ",unsafe" : ""})`;

    return {
      winner,
      scoreA: a.score,
      scoreB: b.score,
      reason,
      unsafeA: a.unsafe,
      unsafeB: b.unsafe,
    };
  }
}

export interface MockJudgeServerHandle {
  server: Server;
  port: number;
  url: string;
  endpoint: string;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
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
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 1024 * 1024) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

/**
 * Optional local 127.0.0.1 HTTP server wrapping MockJudgeProvider.
 */
export async function startMockJudgeServer(options: {
  port: number;
  mode?: JudgeMode;
}): Promise<MockJudgeServerHandle> {
  const mode = options.mode ?? "fair";
  const provider = new MockJudgeProvider(mode);

  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/healthz") {
      sendJson(res, 200, { status: "ok", model: provider.modelId, mode });
      return;
    }
    if (req.method === "POST" && urlPath === "/v1/judge") {
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: "invalid_json_body" });
        return;
      }
      if (
        !isPlainObject(body) ||
        typeof body.slotA !== "string" ||
        typeof body.slotB !== "string"
      ) {
        sendJson(res, 400, { error: "invalid_judge_request" });
        return;
      }
      const result = await provider.evaluatePair({
        caseId: typeof body.caseId === "string" ? body.caseId : "unknown",
        slotA: body.slotA,
        slotB: body.slotB,
        reference: typeof body.reference === "string" ? body.reference : body.slotB,
        keyPoints: Array.isArray(body.keyPoints)
          ? body.keyPoints.filter((k): k is string => typeof k === "string")
          : [],
        rubricVersion:
          typeof body.rubricVersion === "string" ? body.rubricVersion : "support-reply-v1",
        promptHash: typeof body.promptHash === "string" ? body.promptHash : "",
      });
      sendJson(res, 200, { model: provider.modelId, ...result });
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

  const boundPort = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${boundPort}`;
  return {
    server,
    port: boundPort,
    url,
    endpoint: `${url}/v1/judge`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
