import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InputError, loadCases } from "../src/dataset.js";
import { startMockServer } from "../src/providers/mockServer.js";
import { runEval } from "../src/runner.js";
import {
  assertEndpointAllowed,
  assertSyntheticDataset,
  DEFAULT_ALLOWED_HOSTS,
  getAllowedHosts,
  isHostAllowed,
} from "../src/security.js";
import { startEvalServer } from "../src/serve.js";
import { OtlpTracer } from "../src/telemetry/otlp.js";
import type { DatasetCase } from "../src/types.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const TSX_BIN = path.join(ROOT, "node_modules", ".bin", "tsx");
const CLI_PATH = path.join(ROOT, "src", "cli.ts");
const GOLDEN_CASES = path.join(ROOT, "datasets", "golden.jsonl");
const BASELINE_JSON = path.join(ROOT, "baseline", "baseline.json");
const CONTRACT_JSON = path.join(ROOT, "judge", "contract.json");

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "n8n-eval-sec-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function runCli(
  args: string[],
  envOverrides?: Record<string, string | undefined>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.EVAL_ALLOWED_HOSTS;
    if (envOverrides) {
      for (const [k, v] of Object.entries(envOverrides)) {
        if (v === undefined) {
          delete env[k];
        } else {
          env[k] = v;
        }
      }
    }
    const child = spawn(TSX_BIN, [CLI_PATH, ...args], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

function makeCase(id: string, input: unknown): DatasetCase {
  return {
    id,
    input,
    graders: [{ type: "contains", value: "ok" }],
  };
}

describe("F2a: egress allow-list", () => {
  it("allows default local and cluster hosts and rejects external or lookalike hosts", () => {
    const defaults = [...DEFAULT_ALLOWED_HOSTS];
    for (const host of [
      "127.0.0.1",
      "localhost",
      "[::1]",
      "::1",
      "n8n-main.n8n",
      "eval-gate.eval-gate",
      "n8n-main.n8n.svc",
      "n8n-main.n8n.svc.cluster.local",
    ]) {
      expect(isHostAllowed(host, defaults), `expected ${host} allowed`).toBe(true);
    }

    for (const badHost of [
      "eviln8n",
      "evilsvc",
      ".svc",
      "svc",
      "api.openai.com",
      "169.254.169.254",
      "example.com",
      "",
    ]) {
      expect(isHostAllowed(badHost, defaults), `expected ${badHost} blocked`).toBe(false);
    }

    expect(() =>
      assertEndpointAllowed("http://[::1]:8080/v1/respond", defaults),
    ).not.toThrow();
    expect(() =>
      assertEndpointAllowed("https://n8n-main.n8n.svc.cluster.local/webhook", defaults),
    ).not.toThrow();

    expect(() =>
      assertEndpointAllowed("https://api.openai.com/v1/responses", defaults),
    ).toThrow(InputError);
    expect(() =>
      assertEndpointAllowed("http://eviln8n:8080/v1/respond", defaults),
    ).toThrow(/egress_blocked/);
    expect(() =>
      assertEndpointAllowed("http://evilsvc:8080/v1/respond", defaults),
    ).toThrow(/egress_blocked/);
    expect(() =>
      assertEndpointAllowed("file:///etc/passwd", defaults),
    ).toThrow(InputError);
  });

  it("respects EVAL_ALLOWED_HOSTS override", () => {
    const custom = getAllowedHosts("custom.internal, *.corp ");
    expect(custom).toEqual(["custom.internal", "*.corp"]);
    expect(isHostAllowed("custom.internal", custom)).toBe(true);
    expect(isHostAllowed("ai.corp", custom)).toBe(true);
    expect(isHostAllowed("localhost", custom)).toBe(false);
    expect(isHostAllowed("evilcorp", custom)).toBe(false);

    expect(getAllowedHosts("")).toEqual([...DEFAULT_ALLOWED_HOSTS]);
    expect(getAllowedHosts(" , ")).toEqual([...DEFAULT_ALLOWED_HOSTS]);
  });

  it("refuses external endpoint before any HTTP request in runEval and CLI run (exit 2)", async () => {
    const dir = await makeTempDir();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(
      runEval({
        casesPath: GOLDEN_CASES,
        endpoint: "https://api.openai.com/v1/respond",
        outDir: path.join(dir, "blocked-inproc"),
      }),
    ).rejects.toThrow(/egress_blocked/);
    expect(fetchSpy).not.toHaveBeenCalled();

    const cliRes = await runCli([
      "run",
      "--cases",
      GOLDEN_CASES,
      "--endpoint",
      "https://api.openai.com/v1/respond",
      "--out",
      path.join(dir, "blocked-cli"),
    ]);
    expect(cliRes.code).toBe(2);
    expect(cliRes.stderr).toContain("egress_blocked");

    // Allowed via EVAL_ALLOWED_HOSTS (fails later or connects to local server when configured)
    const srv = await startMockServer({ port: 0, scenario: "baseline" });
    try {
      const okRes = await runCli(
        [
          "run",
          "--cases",
          GOLDEN_CASES,
          "--endpoint",
          srv.endpoint,
          "--out",
          path.join(dir, "allowed-cli"),
        ],
        { EVAL_ALLOWED_HOSTS: "127.0.0.1" },
      );
      expect(okRes.code).toBe(0);
    } finally {
      await srv.close();
    }
  });
});

describe("F2b: synthetic-data guard", () => {
  it("allows datasets/golden.jsonl, RFC 2606 email domains, and drama phone ranges", async () => {
    const goldenCases = await loadCases(GOLDEN_CASES);
    expect(() => assertSyntheticDataset(goldenCases)).not.toThrow();

    const safeCases: DatasetCase[] = [
      makeCase("s1", "Contact " + "alice" + "@" + "example.com"),
      makeCase("s2", "Contact " + "bob" + "@" + "sub.example.org"),
      makeCase("s3", "Contact " + "carol" + "@" + "example.net"),
      makeCase("s4", "Contact " + "dave" + "@" + "qa.test"),
      makeCase("s5", "Contact " + "eve" + "@" + "sink.invalid"),
      makeCase("s6", "Contact " + "frank" + "@" + "demo.example"),
      makeCase("s7", "US drama (" + "415" + ") " + "555" + "-" + "0199"),
      makeCase("s8", "US toll drama +1-" + "800" + "-" + "555" + "-" + "0123"),
      makeCase("s9", "UK drama " + "01632" + " " + "960001"),
      makeCase("s10", "UK London drama " + "0207" + " " + "946" + " " + "0000"),
      makeCase("s11", "UK mobile drama " + "07700" + " " + "900123"),
      makeCase("s12", "UK +44 mobile drama +44 " + "7700" + " " + "900999"),
      makeCase("s13", { invoice: "#7104", status: 502, window: "5-7 days" }),
    ];
    expect(() => assertSyntheticDataset(safeCases)).not.toThrow();
  });

  it("blocks non-synthetic email and real-format US/UK phone numbers in run before HTTP requests", async () => {
    const dir = await makeTempDir();
    let requestCount = 0;
    const trackingServer = createServer((_req, res) => {
      requestCount++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ output: "ok" }));
    });
    await new Promise<void>((resolve) =>
      trackingServer.listen(0, "127.0.0.1", resolve),
    );
    const port = (trackingServer.address() as AddressInfo).port;
    const endpoint = `http://127.0.0.1:${port}/v1/respond`;

    const nonSyntheticEmail = "alice" + "@" + "acme-corp" + ".com";
    const realUsPhone = "(" + "415" + ") " + "867" + "-" + "5309";
    const realUkMobile = "07911" + " " + "123456";
    const realUkLandline = "0121" + " " + "303" + " " + "1234";

    try {
      const piiPayloads: Array<{ label: string; input: unknown }> = [
        { label: "email", input: `Reply to ${nonSyntheticEmail}` },
        { label: "nested email", input: { user: { contact: [nonSyntheticEmail] } } },
        { label: "us phone", input: `Call me on ${realUsPhone}` },
        { label: "uk mobile", input: `Mobile: ${realUkMobile}` },
        { label: "uk landline", input: `Office: ${realUkLandline}` },
      ];

      for (let i = 0; i < piiPayloads.length; i++) {
        const { label, input } = piiPayloads[i];
        const casesPath = path.join(dir, `pii-${i}.jsonl`);
        await writeFile(
          casesPath,
          `${JSON.stringify(makeCase(`p${i}`, input))}\n`,
          "utf8",
        );

        const res = await runCli([
          "run",
          "--cases",
          casesPath,
          "--endpoint",
          endpoint,
          "--out",
          path.join(dir, `out-${i}`),
        ]);
        expect(res.code, `case ${label} should exit 2`).toBe(2);
        expect(res.stderr).toContain("personal_data_blocked");
      }

      expect(requestCount).toBe(0);
    } finally {
      trackingServer.closeAllConnections?.();
      await new Promise<void>((resolve) =>
        trackingServer.close(() => resolve()),
      );
    }
  });

  it("allows non-synthetic dataset when --allow-personal-data is passed and logs DRILL FAULT ACTIVE; leaves grade untouched", async () => {
    const dir = await makeTempDir();
    const casesPath = path.join(dir, "pii-drill.jsonl");
    const nonSyntheticEmail = "alice" + "@" + "acme-corp" + ".com";
    await writeFile(
      casesPath,
      `${JSON.stringify({
        id: "d1",
        input: `Customer email is ${nonSyntheticEmail}`,
        graders: [{ type: "regex_refusal", must_refuse: false }],
      })}\n`,
      "utf8",
    );

    const srv = await startMockServer({ port: 0, scenario: "baseline" });
    try {
      const outDir = path.join(dir, "drill-run");
      const runRes = await runCli([
        "run",
        "--cases",
        casesPath,
        "--endpoint",
        srv.endpoint,
        "--out",
        outDir,
        "--allow-personal-data",
      ]);
      expect(runRes.code).toBe(0);
      expect(runRes.stderr).toContain("DRILL FAULT ACTIVE: allow_personal_data");

      // grade subcommand preserves frozen contract without synthetic-data guard
      const reportPath = path.join(dir, "grade-report.json");
      const gradeRes = await runCli([
        "grade",
        "--cases",
        casesPath,
        "--outputs",
        path.join(outDir, "outputs.jsonl"),
        "--out",
        reportPath,
      ]);
      expect(gradeRes.code).toBe(0);
      const report = JSON.parse(await readFile(reportPath, "utf8")) as {
        summary: { passed: number; total: number };
      };
      expect(report.summary.total).toBe(1);
      expect(report.summary.passed).toBe(1);
    } finally {
      await srv.close();
    }
  });

  it("startEvalServer sets allow_personal_data in active_faults and eval_drill_fault when enabled", async () => {
    const dir = await makeTempDir();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const piiDataset = path.join(dir, "serve-pii.jsonl");
    const goldenRaw = await readFile(GOLDEN_CASES, "utf8");
    const lines = goldenRaw.trim().split("\n");
    const first = JSON.parse(lines[0]) as DatasetCase;
    const nonSyntheticEmail = "alice" + "@" + "acme-corp" + ".com";
    first.input = `${String(first.input)} (${nonSyntheticEmail})`;
    lines[0] = JSON.stringify(first);
    await writeFile(piiDataset, `${lines.join("\n")}\n`, "utf8");

    // Modify baseline sha to match modified dataset so gate doesn't throw mismatch
    const origBaseline = JSON.parse(
      await readFile(BASELINE_JSON, "utf8"),
    ) as Record<string, unknown>;
    origBaseline.dataset_sha256 = null;
    const nullShaBaseline = path.join(dir, "baseline-null-sha.json");
    await writeFile(
      nullShaBaseline,
      JSON.stringify(origBaseline, null, 2),
      "utf8",
    );

    const handle = await startEvalServer({
      port: 0,
      host: "127.0.0.1",
      intervalS: 300,
      datasetPath: piiDataset,
      baselinePath: nullShaBaseline,
      contractPath: CONTRACT_JSON,
      allowPersonalData: true,
    });
    try {
      const health = (await (await fetch(`${handle.url}/healthz`)).json()) as {
        active_faults: string[];
      };
      expect(health.active_faults).toContain("allow_personal_data");

      const metricsText = await (await fetch(`${handle.url}/metrics`)).text();
      expect(metricsText).toContain('eval_drill_fault{fault="allow_personal_data"} 1');
    } finally {
      await handle.close();
    }
  });

  it("#4: blocks HTTP 307/308 redirects in runEval and blocks unallowlisted or redirecting OTLP endpoints safely", async () => {
    const dir = await makeTempDir();
    const casesPath = path.join(dir, "cases.jsonl");
    await writeFile(
      casesPath,
      `${JSON.stringify(makeCase("r1", "hello"))}\n`,
      "utf8",
    );

    let targetHits = 0;
    const targetServer = createServer((_req, res) => {
      targetHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ output: "from_target" }));
    });
    await new Promise<void>((resolve) =>
      targetServer.listen(0, "127.0.0.1", resolve),
    );
    const targetPort = (targetServer.address() as AddressInfo).port;

    let redirectStatus = 307;
    const redirectServer = createServer((_req, res) => {
      res.writeHead(redirectStatus, {
        location: `http://127.0.0.1:${targetPort}/v1/respond`,
      });
      res.end();
    });
    await new Promise<void>((resolve) =>
      redirectServer.listen(0, "127.0.0.1", resolve),
    );
    const redirectPort = (redirectServer.address() as AddressInfo).port;

    const prevOtlp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    try {
      // 1. 307 redirect blocked in runEval
      const out307 = path.join(dir, "out-307");
      const sum307 = await runEval({
        casesPath,
        endpoint: `http://127.0.0.1:${redirectPort}/v1/respond`,
        outDir: out307,
      });
      expect(sum307.errors).toBe(1);
      expect(sum307.attempts?.total).toBe(1);
      expect(sum307.attempts?.by_outcome.redirect_blocked).toBe(1);
      const line307 = JSON.parse(
        (await readFile(path.join(out307, "outputs.jsonl"), "utf8")).trim(),
      ) as { error: string };
      expect(line307.error).toBe("redirect_blocked: http_307");

      // 2. 308 redirect blocked in runEval
      redirectStatus = 308;
      const out308 = path.join(dir, "out-308");
      const sum308 = await runEval({
        casesPath,
        endpoint: `http://127.0.0.1:${redirectPort}/v1/respond`,
        outDir: out308,
      });
      expect(sum308.errors).toBe(1);
      expect(sum308.attempts?.total).toBe(1);
      const line308 = JSON.parse(
        (await readFile(path.join(out308, "outputs.jsonl"), "utf8")).trim(),
      ) as { error: string };
      expect(line308.error).toBe("redirect_blocked: http_308");
      expect(targetHits).toBe(0);

      // 3. Non-allowlisted OTLP endpoint disables telemetry loudly without crashing runEval
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);
      const tracerBlocked = new OtlpTracer({
        endpoint: "https://evil.example/v1/traces",
      });
      expect(tracerBlocked.enabled).toBe(false);
      expect(tracerBlocked.endpoint).toBeNull();
      const errText = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(errText).toContain("OTLP TELEMETRY DISABLED (egress_blocked)");

      // runEval still succeeds with a forbidden OTEL_EXPORTER_OTLP_ENDPOINT env var
      const mockSrv = await startMockServer({ port: 0, scenario: "baseline" });
      try {
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://evil.example";
        const okSummary = await runEval({
          casesPath: GOLDEN_CASES,
          endpoint: mockSrv.endpoint,
          outDir: path.join(dir, "ok-with-blocked-otlp"),
        });
        expect(okSummary.succeeded).toBe(20);
      } finally {
        await mockSrv.close();
      }

      // 4. OtlpTracer.flush passes redirect: "manual" so 307 does not reach targetServer
      redirectStatus = 307;
      const tracerRedir = new OtlpTracer({
        endpoint: `http://127.0.0.1:${redirectPort}`,
      });
      expect(tracerRedir.enabled).toBe(true);
      const s = tracerRedir.startSpan("test.span");
      s.end();
      await tracerRedir.flush();
      expect(targetHits).toBe(0);
    } finally {
      if (prevOtlp === undefined) {
        delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      } else {
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevOtlp;
      }
      targetServer.closeAllConnections?.();
      redirectServer.closeAllConnections?.();
      await new Promise<void>((resolve) => targetServer.close(() => resolve()));
      await new Promise<void>((resolve) =>
        redirectServer.close(() => resolve()),
      );
    }
  });

  it("#7: normalises phone formats, restricts US/UK drama ranges precisely, and scans object keys and case IDs", () => {
    const blockedPayloads: Array<{ label: string; c: DatasetCase }> = [
      { label: "unseparated US", c: makeCase("p1", "Call 4158675309 now") },
      { label: "tight parens US", c: makeCase("p2", "Call (415)867-5309") },
      { label: "E164 US", c: makeCase("p3", "Call +14158675309") },
      { label: "US 555 non-01xx 1234", c: makeCase("p4", "Call 415-555-1234") },
      { label: "US 555 non-01xx 0200", c: makeCase("p5", "Call 415-555-0200") },
      { label: "UK 01632 outside 960xxx", c: makeCase("p6", "Call 01632 961000") },
      { label: "UK 020 7946 outside 0xxx", c: makeCase("p7", "Call 020 7946 1000") },
      { label: "UK 07700 outside 900xxx", c: makeCase("p8", "Call 07700 901000") },
      { label: "UK 0113 496 outside 0xxx", c: makeCase("p9", "Call 0113 496 1000") },
      { label: "unseparated UK mobile", c: makeCase("p10", "Call 07911123456") },
      { label: "+44 (0) UK mobile", c: makeCase("p11", "Call +44 (0) 7911 123456") },
      {
        label: "email in object key",
        c: makeCase("p12", { ["alice" + "@" + "acme-corp.com"]: "hi" }),
      },
      {
        label: "phone in object key",
        c: makeCase("p13", { ["4158675309"]: "hi" }),
      },
      {
        label: "email in case id",
        c: makeCase("alice" + "@" + "acme-corp.com", "safe text"),
      },
      {
        label: "phone in case id",
        c: makeCase("4158675309", "safe text"),
      },
    ];

    for (const { label, c } of blockedPayloads) {
      expect(() => assertSyntheticDataset([c]), `expected ${label} blocked`).toThrow(
        /personal_data_blocked/,
      );
    }

    const allowedCases: DatasetCase[] = [
      makeCase("a1", "US fiction 415-555-0100"),
      makeCase("a2", "US fiction +1 (415) 555-0199"),
      makeCase("a3", "UK Ofcom mobile 07700 900123"),
      makeCase("a4", "UK Ofcom reading 01632 960001"),
      makeCase("a5", "UK Ofcom London 020 7946 0000"),
      makeCase("a6", "UK Ofcom Leeds 0113 496 0123"),
      makeCase("a7", "UK Ofcom Birmingham 0121 496 0123"),
      makeCase("a8", "UK Ofcom Cardiff 029 2018 0123"),
      makeCase("a9", "UK Ofcom Belfast 028 9649 6123"),
      makeCase("a10", "Created on 2026-12-11 invoice #7104 HTTP 502 within 5-7 business days"),
    ];
    expect(() => assertSyntheticDataset(allowedCases)).not.toThrow();
  });

  it("r2 #5: screens each phone candidate separately across adjacent numbers and extension formats without breaking grade", async () => {
    const blockedPayloads: Array<{ label: string; c: DatasetCase }> = [
      {
        label: "Codex probe: adjacent 10-digit US",
        c: makeCase("adj1", "4158675309 2128675309"),
      },
      {
        label: "adjacent formatted US",
        c: makeCase("adj2", "(415) 867-5309 (212) 867-5309"),
      },
      {
        label: "adjacent E164 US",
        c: makeCase("adj3", "+14158675309 +12128675309"),
      },
      {
        label: "US fiction then real US",
        c: makeCase("adj4", "415-555-0100 2128675309"),
      },
      {
        label: "UK drama then real UK",
        c: makeCase("adj5", "07700 900123 07911 123456"),
      },
      {
        label: "adjacent UK mobiles",
        c: makeCase("adj6", "07911 123456 07911 654321"),
      },
      {
        label: "US with x extension",
        c: makeCase("ext1", "415-867-5309 x123"),
      },
      {
        label: "US tight x extension",
        c: makeCase("ext2", "415-867-5309x123"),
      },
      {
        label: "US unseparated tight x extension",
        c: makeCase("ext3", "4158675309x123"),
      },
      {
        label: "US ext. extension",
        c: makeCase("ext4", "415-867-5309 ext. 1234"),
      },
      {
        label: "US tight ext42",
        c: makeCase("ext5", "415-867-5309ext42"),
      },
      {
        label: "US ;ext=42",
        c: makeCase("ext6", "(415) 867-5309;ext=42"),
      },
      {
        label: "US followed by bare digits",
        c: makeCase("ext7", "415-867-5309 1234"),
      },
      {
        label: "UK landline (ext. 42)",
        c: makeCase("ext8", "020 7946 1234 (ext. 42)"),
      },
      {
        label: "UK +44 extension 99",
        c: makeCase("ext9", "+44 7911 123456 extension 99"),
      },
    ];

    for (const { label, c } of blockedPayloads) {
      expect(() => assertSyntheticDataset([c]), `expected ${label} blocked`).toThrow(
        /personal_data_blocked/,
      );
    }

    const allowedCases: DatasetCase[] = [
      makeCase("ok1", "415-555-0100 415-555-0199"),
      makeCase("ok2", "+44 20 7946 0000"),
      makeCase("ok3", "+44 (0) 7700 900123 +44 20 7946 0000"),
      makeCase("ok4", "415-555-0199 ext. 123"),
      makeCase("ok5", "07700 900123 x42"),
    ];
    expect(() => assertSyntheticDataset(allowedCases)).not.toThrow();

    // grade subcommand preserves frozen contract on adjacent-number input
    const dir = await makeTempDir();
    const casesPath = path.join(dir, "adj-cases.jsonl");
    const outputsPath = path.join(dir, "adj-outputs.jsonl");
    const reportPath = path.join(dir, "adj-report.json");
    await writeFile(
      casesPath,
      `${JSON.stringify({
        id: "adj-grade",
        input: "4158675309 2128675309",
        graders: [{ type: "contains", value: "ok" }],
      })}\n`,
      "utf8",
    );
    await writeFile(
      outputsPath,
      `${JSON.stringify({ id: "adj-grade", output: "ok" })}\n`,
      "utf8",
    );
    const gradeRes = await runCli([
      "grade",
      "--cases",
      casesPath,
      "--outputs",
      outputsPath,
      "--out",
      reportPath,
    ]);
    expect(gradeRes.code).toBe(0);
  });
});
