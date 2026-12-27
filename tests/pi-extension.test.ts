import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseCliArgs } from "../src/cli.js";
import {
  createGeminiBudgetPiExtension,
  formatBudgetMarkdown,
  type PiExtensionAPI,
} from "../src/harnesses/pi-extension.js";
import { aggregateTelemetry } from "../src/core/telemetry.js";

describe("CLI argument parser & Pi Coding Agent extension", () => {
  it("parses --version, --target-runway-days, and up to 2160h without side effects on import", () => {
    assert.equal(parseCliArgs(["--version"]).command, "version");
    const parsed = parseCliArgs([
      "report",
      "--projects",
      "example-proj-1,example-proj-2",
      "--hours",
      "2160",
      "--target-runway-days",
      "180",
      "--json",
    ]);
    assert.equal(parsed.command, "report");
    assert.equal(parsed.hours, 2160);
    assert.equal(parsed.overrides.targetRunwayDays, 180);
    assert.equal(parsed.json, true);
  });

  it("registers /budget & gcp_budget with promptSnippet, rejects unknown setup flags, and renders warnings in Markdown", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gbm-pi-test-"));
    const commands = new Map<
      string,
      (args: string, ctx: { ui: { notify: (m: string, l?: string) => void } }) => Promise<void> | void
    >();
    let registeredSnippet: string | undefined;

    const mockPi: PiExtensionAPI = {
      registerCommand(name, spec) {
        commands.set(name, spec.handler);
      },
      registerTool(spec) {
        registeredSnippet = spec.promptSnippet;
      },
    };

    try {
      await createGeminiBudgetPiExtension(mockPi, { configDir: tmpDir, env: {} });
      assert.ok(commands.has("budget"));
      assert.ok(registeredSnippet && registeredSnippet.length > 10);

      const notices: Array<{ msg: string; level?: string }> = [];
      const ctx = {
        ui: {
          notify(msg: string, level?: string) {
            notices.push({ msg, level });
          },
        },
      };

      // Typo flag must error instead of silently saving empty config
      await commands.get("budget")!("setup --project example-proj-1", ctx);
      assert.equal(notices[notices.length - 1]?.level, "error");

      // Valid setup saves cleanly
      await commands.get("budget")!(
        "setup --projects example-proj-1,example-proj-2 --credit-grant 25000 --target-runway-days 180",
        ctx
      );
      assert.ok(notices.some((n) => n.msg.includes("example-proj-1, example-proj-2")));

      // /budget help prints usage
      await commands.get("budget")!("help", ctx);
      assert.ok(notices[notices.length - 1]?.msg.includes("/budget stop"));

      // formatBudgetMarkdown includes warnings section
      const now = Date.parse("2026-06-01T12:00:00.000Z");
      const sample = aggregateTelemetry({
        rawByProject: [
          {
            project: "example-proj-1",
            tokenSeries: [],
            invocationSeries: [],
            ttftSeries: [],
            e2eSeries: [],
            aiStudioRequestSeries: [],
            aiStudioLatencySeries: [],
            aiStudioOutputTokenSeries: [],
            aiStudioInputTokenSeries: [],
            cloudRunRequestSeries: [],
            cloudRunInstanceSeries: [],
            errors: ["example-proj-1: PERMISSION_DENIED"],
          },
        ],
        projects: ["example-proj-1"],
        windowHours: 24,
        startMs: now - 24 * 3_600_000,
        endMs: now,
        alignSeconds: 3600,
      });
      const md = formatBudgetMarkdown(sample);
      assert.ok(md.includes("## Warnings"));
      assert.ok(md.includes("PERMISSION_DENIED"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
