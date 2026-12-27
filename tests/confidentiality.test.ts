import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

describe("confidentiality & public-catalog gate", () => {
  it("passes with zero findings across the repository", async () => {
    const modUrl = pathToFileURL(path.join(REPO_ROOT, "scripts", "check-confidentiality.mjs")).href;
    const { scanRepository } = (await import(modUrl)) as {
      scanRepository: (root?: string) => { filesScanned: number; findings: string[] };
    };
    const { filesScanned, findings } = scanRepository(REPO_ROOT);
    assert.ok(filesScanned > 10);
    assert.deepEqual(findings, []);
  });

  it("catches synthetic secret, email, non-GA model, and Cloud Run host leaks", async () => {
    const modUrl = pathToFileURL(path.join(REPO_ROOT, "scripts", "check-confidentiality.mjs")).href;
    const { scanRepository } = (await import(modUrl)) as {
      scanRepository: (root?: string) => { filesScanned: number; findings: string[] };
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gbm-conf-neg-"));
    try {
      fs.writeFileSync(
        path.join(tmpDir, "leak.txt"),
        [
          "contact: dev" + "@personal-domain.test",
          "model: " + "gemini-" + "99-unreleased-preview",
          "host: secret-svc-abc123." + "a.run.app",
          "key: " + "AI" + "zaSyFakeKey1234567890abcd",
        ].join("\n"),
        "utf8"
      );
      const { findings } = scanRepository(tmpDir);
      assert.ok(findings.some((f) => f.includes("[EMAIL]")));
      assert.ok(findings.some((f) => f.includes("[NON-PUBLIC-MODEL]")));
      assert.ok(findings.some((f) => f.includes("Live Cloud Run deployment host")));
      assert.ok(findings.some((f) => f.includes("Google API key")));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
