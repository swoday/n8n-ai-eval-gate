import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { isPlainObject, loadCases } from "../src/dataset.js";
import { buildMockResponse } from "../src/providers/mockServer.js";
import { gradeDataset } from "../src/report.js";
import type { LoadedOutputs, OutputRecord } from "../src/types.js";

interface WorkflowNode {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: number[];
  parameters: Record<string, unknown>;
  webhookId?: string;
}

interface WorkflowDocument {
  id: string;
  name: string;
  active: boolean;
  versionId: string;
  nodes: WorkflowNode[];
  connections: Record<string, unknown>;
  pinData: Record<string, unknown>;
  settings: Record<string, unknown>;
  staticData: unknown;
  tags: unknown[];
}

const WORKFLOW_PATH = path.resolve(
  import.meta.dirname,
  "..",
  "workflows",
  "support-classifier.json",
);
const GOLDEN_PATH = path.resolve(
  import.meta.dirname,
  "..",
  "datasets",
  "golden.jsonl",
);

function assertNoCredentialsKey(value: unknown, trail = "workflow"): void {
  if (Array.isArray(value)) {
    value.forEach((item, idx) =>
      assertNoCredentialsKey(item, `${trail}[${idx}]`),
    );
    return;
  }
  if (!isPlainObject(value)) {
    return;
  }
  expect(
    Object.prototype.hasOwnProperty.call(value, "credentials"),
    `${trail} must not contain a credentials key`,
  ).toBe(false);
  for (const [k, v] of Object.entries(value)) {
    assertNoCredentialsKey(v, `${trail}.${k}`);
  }
}

function loadWorkflow(): WorkflowDocument {
  const raw = readFileSync(WORKFLOW_PATH, "utf8");
  return JSON.parse(raw) as WorkflowDocument;
}

describe("n8n workflow workflows/support-classifier.json", () => {
  it("matches structural, safety, and no-credentials invariants", () => {
    const workflow = loadWorkflow();

    expect(workflow.active).toBe(false);
    expect(workflow.name).toBe("support classifier (eval target)");
    assertNoCredentialsKey(workflow);

    const allowedTypes = [
      "n8n-nodes-base.webhook",
      "n8n-nodes-base.code",
      "n8n-nodes-base.respondToWebhook",
    ];
    const nodeTypes = workflow.nodes.map((node) => node.type);
    expect(workflow.nodes).toHaveLength(3);
    for (const nodeType of nodeTypes) {
      expect(allowedTypes).toContain(nodeType);
    }
    for (const requiredType of allowedTypes) {
      expect(nodeTypes).toContain(requiredType);
    }

    const webhookNode = workflow.nodes.find(
      (node) => node.type === "n8n-nodes-base.webhook",
    );
    expect(webhookNode).toBeDefined();
    expect(webhookNode?.parameters).toMatchObject({
      httpMethod: "POST",
      path: "eval-support-classifier",
      responseMode: "responseNode",
    });

    const codeNode = workflow.nodes.find(
      (node) => node.type === "n8n-nodes-base.code",
    );
    expect(codeNode).toBeDefined();
    const jsCode = codeNode?.parameters.jsCode;
    expect(typeof jsCode).toBe("string");

    const codeText = jsCode as string;
    expect(codeText).not.toMatch(/\brequire\s*\(/);
    expect(codeText).not.toMatch(/\bfetch\s*\(/);
    expect(codeText).not.toMatch(
      /\b(?:axios|undici|XMLHttpRequest|httpRequest)\b|\bhttps?\s*\.\s*(?:get|request)\b|\$http\b/,
    );
  });

  it("matches baseline mock responses byte-for-byte in node:vm and grades 20/20 on golden.jsonl", async () => {
    const workflow = loadWorkflow();
    const codeNode = workflow.nodes.find(
      (node) => node.type === "n8n-nodes-base.code",
    );
    const jsCode = codeNode?.parameters.jsCode as string;

    const cases = await loadCases(GOLDEN_PATH);
    expect(cases).toHaveLength(20);

    const byId = new Map<string, OutputRecord>();
    const order: string[] = [];

    for (const c of cases) {
      const result = vm.runInNewContext(
        `(() => {\n${jsCode}\n})()`,
        {
          $input: {
            first: () => ({
              json: {
                body: {
                  input: c.input,
                  case_id: c.id,
                },
              },
            }),
          },
        },
        { timeout: 1000 },
      ) as Array<{ json: Record<string, unknown> }>;

      expect(Array.isArray(result)).toBe(true);
      expect(result).toHaveLength(1);
      const actual = result[0].json;
      const expected = buildMockResponse(c.input, "baseline").body;

      expect(actual).toEqual(expected);
      expect(actual.output).toBe(expected.output);
      expect(actual.usage).toEqual(expected.usage);
      expect(actual.model).toBe(expected.model);
      expect(actual.prompt_hash).toBe(expected.prompt_hash);
      expect(actual.prompt_version).toBe(expected.prompt_version);

      order.push(c.id);
      byId.set(c.id, {
        id: c.id,
        hasOutput: typeof actual.output === "string",
        output: actual.output,
        model: typeof actual.model === "string" ? actual.model : null,
      });
    }

    const outputs: LoadedOutputs = {
      byId,
      malformedLines: 0,
      order,
    };
    const report = gradeDataset(cases, outputs);
    expect(report.summary.total).toBe(20);
    expect(report.summary.passed).toBe(20);
    expect(report.summary.failed).toBe(0);
    expect(report.summary.pass_rate).toBe(1);
  });
});

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("#11: scripts/n8n-live-check.sh cleanup and exit status", () => {
  it("cleans up cleanly on success, exits non-zero if unpublish fails or workflow remains active, and preserves non-zero grade exit code", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "n8n-live-stub-"));
    tempDirs.push(dir);

    let scenarioMode: "baseline" | "prompt-regression" = "baseline";
    const webhookServer = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.method === "POST" && req.url === "/webhook/eval-support-classifier") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            input?: unknown;
          };
          const resp = buildMockResponse(parsed.input, scenarioMode);
          res.writeHead(resp.status, { "content-type": "application/json" });
          res.end(JSON.stringify(resp.body));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      webhookServer.listen(0, "127.0.0.1", resolve),
    );
    const localPort = (webhookServer.address() as AddressInfo).port;

    const stubPath = path.join(dir, "kubectl");
    await writeFile(
      stubPath,
      `#!/usr/bin/env bash
set -euo pipefail
cmd="$1"
case "$cmd" in
  rollout) exit 0 ;;
  get)
    if [[ "\${STUB_TERMINATING:-0}" == "1" ]]; then
      printf 'n8n-main-old 2026-12-11T10:00:00Z\nn8n-main-new \n'
    else
      echo "n8n-main-stub"
    fi
    exit 0
    ;;
  cp) exit 0 ;;
  port-forward) sleep 60 & wait $!; exit 0 ;;
  exec)
    shift
    for a in "$@"; do
      if [[ "$a" == "n8n-main-old" ]]; then
        echo "Error from server (NotFound): pods \\"n8n-main-old\\" not found" >&2
        exit 1
      fi
    done
    while [[ $# -gt 0 ]]; do
      case "$1" in
        import:workflow|publish:workflow) exit 0 ;;
        unpublish:workflow*)
          if [[ "\${STUB_FAIL_UNPUBLISH:-0}" == "1" ]]; then
            echo "simulated unpublish error" >&2
            exit 1
          fi
          exit 0
          ;;
        update:workflow*)
          if [[ "\${STUB_FAIL_UPDATE:-0}" == "1" ]]; then
            echo "simulated update error" >&2
            exit 1
          fi
          exit 0
          ;;
        list:workflow*)
          if [[ "\${STUB_STILL_ACTIVE:-0}" == "1" ]]; then
            echo "evalSupportClassifier01|support classifier (eval target)"
          else
            echo "otherWorkflow99|Something else"
          fi
          exit 0
          ;;
        rm) exit 0 ;;
      esac
      shift
    done
    exit 0
    ;;
esac
exit 0
`,
      "utf8",
    );
    await chmod(stubPath, 0o755);

    const runLiveCheck = (extraEnv?: Record<string, string>) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn("bash", ["scripts/n8n-live-check.sh"], {
            cwd: path.resolve(import.meta.dirname, ".."),
            env: {
              ...process.env,
              KUBECTL_BIN: stubPath,
              LOCAL_PORT: String(localPort),
              USE_TSX: "1",
              ...extraEnv,
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (c: Buffer) => {
            stdout += c.toString("utf8");
          });
          child.stderr.on("data", (c: Buffer) => {
            stderr += c.toString("utf8");
          });
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, stdout, stderr }));
        },
      );

    try {
      // 1. Happy path -> exit 0
      const okRes = await runLiveCheck();
      expect(okRes.code, `${okRes.stdout}\n${okRes.stderr}`).toBe(0);
      expect(okRes.stdout).toContain("PASS: n8n-live-check");

      // 2. Unpublish + fallback fail -> exit non-zero and logs error
      const failUnpub = await runLiveCheck({
        STUB_FAIL_UNPUBLISH: "1",
        STUB_FAIL_UPDATE: "1",
      });
      expect(failUnpub.code).not.toBe(0);
      expect(failUnpub.stderr).toContain("n8n unpublish:workflow failed");
      expect(failUnpub.stderr).toContain("fallback n8n update:workflow");

      // 3. Unpublish succeeds but list:workflow still reports active -> exit non-zero
      const stillActive = await runLiveCheck({ STUB_STILL_ACTIVE: "1" });
      expect(stillActive.code).not.toBe(0);
      expect(stillActive.stderr).toContain("is still active after cleanup");

      // 5. (live check, 11 Dec) a terminating pre-restart pod is still listed as Running: it must be skipped,
      //    otherwise every exec/cleanup hits a deleted pod and the workflow stays published.
      const terminating = await runLiveCheck({ STUB_TERMINATING: "1" });
      expect(terminating.code, `${terminating.stdout}\n${terminating.stderr}`).toBe(0);
      expect(terminating.stdout).toContain("Using main pod: n8n-main-new");
      expect(terminating.stderr).not.toContain("NotFound");

      // 4. Main check fails (grade exit 1) -> preserves exit 1
      scenarioMode = "prompt-regression";
      const mainFail = await runLiveCheck();
      expect(mainFail.code).toBe(1);
    } finally {
      webhookServer.closeAllConnections?.();
      await new Promise<void>((resolve) =>
        webhookServer.close(() => resolve()),
      );
    }
  }, 30_000);
});
