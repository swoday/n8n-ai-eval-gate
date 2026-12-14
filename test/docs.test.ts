import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { GateBaseline } from "../src/gate/index.js";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("documentation facts consistency", () => {
  it("r2 #7: DEFEND.md accurately describes runner concurrency default 2 and current baseline measurements, and public docs omit forbidden terms", async () => {
    const [defend, readme, design, baselineRaw] = await Promise.all([
      readFile(path.join(ROOT, "DEFEND.md"), "utf8"),
      readFile(path.join(ROOT, "README.md"), "utf8"),
      readFile(path.join(ROOT, "DESIGN.md"), "utf8"),
      readFile(path.join(ROOT, "baseline", "baseline.json"), "utf8"),
    ]);

    const baseline = JSON.parse(baselineRaw) as GateBaseline;
    expect(baseline.p95_latency_runs_ms).toBeDefined();

    // Concurrency default is 2, not sequential
    expect(defend).not.toContain("executes cases sequentially");
    expect(defend).toMatch(/--concurrency\s+2|`concurrency`\s+`?2`?|concurrency\s+`?2`?/i);

    // Current baseline numbers in DEFEND.md match baseline/baseline.json
    const runsStr = baseline.p95_latency_runs_ms!.join(", ");
    expect(defend).toContain(runsStr);
    expect(defend).toContain(`${baseline.p95_latency_ms} ms`);

    // Q12 in DEFEND.md must not present historical [33, 16, 17, 17, 17] as the current baseline
    const q12Start = defend.indexOf("12. **Why is `baseline/baseline-k3d.json`");
    expect(q12Start).toBeGreaterThan(-1);
    const q12Section = defend.slice(q12Start, defend.indexOf("13. **", q12Start));
    expect(q12Section).toContain(runsStr);
    expect(q12Section).not.toContain("33, 16, 17, 17, 17");

    // No internal gate-name word in README, DESIGN, or DEFEND (word assembled at runtime so text scrubs never rewrite it)
    const bannedWord = ["CA", "IC"].join("");
    for (const [name, content] of [
      ["README.md", readme],
      ["DESIGN.md", design],
      ["DEFEND.md", defend],
    ]) {
      expect(content, `${name} must not contain the internal gate name`).not.toMatch(new RegExp(`\\b${bannedWord}\\b`, "i"));
    }
  });
});
