import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { computeModelCost, getModelRate, loadUserModelRates, projectMonthlyUsd } from "../src/core/pricing.js";

describe("pricing engine", () => {
  it("computes gross ceiling vs 90% implicit cache net spend for gemini-2.5-pro", () => {
    const c = computeModelCost({
      model: "gemini-2.5-pro",
      input: 1_000_000,
      cacheRead: 0,
      output: 100_000,
      implicitCachePct: 90,
    });
    assert.equal(c.isImplicitCacheModel, true);
    assert.equal(c.grossUsd.toFixed(4), "2.2500");
    assert.equal(c.netUsd.toFixed(4), "1.2375");
    assert.ok(c.cacheSavedUsd > 1.0);
  });

  it("matches longest prefix boundary so flash-lite and flash-image never misprice as flash", () => {
    const lite = getModelRate("gemini-2.5-flash-lite-001");
    assert.equal(lite.input, 0.1);
    assert.equal(lite.output, 0.4);

    const img = getModelRate("gemini-2.5-flash-image-001");
    assert.equal(img.output, 30.0);
    assert.equal(img.implicitCacheEligible, false);
  });

  it("prevents Object.prototype collisions and NaN propagation", () => {
    const protoRate = getModelRate("constructor");
    assert.equal(protoRate.tier, "unknown");
    assert.equal(typeof protoRate.input, "number");

    const safe = computeModelCost({
      model: "constructor",
      input: Number.NaN,
      cacheRead: -50,
      output: Number.POSITIVE_INFINITY,
      implicitCachePct: Number.NaN,
    });
    assert.equal(Number.isFinite(safe.netUsd), true);
    assert.equal(safe.netUsd, 0);
  });

  it("loads custom local model rates safely without prototype pollution", () => {
    const tmp = path.join(os.tmpdir(), `gbm-models-${Date.now()}.json`);
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        "": { input: 99, output: 99 },
        __proto__: { input: 99, output: 99 },
        "custom-model-v1": { input: 2.0, output: 8.0, cacheRead: 0.2, tier: "frontier" },
      }),
      "utf8"
    );
    try {
      const custom = loadUserModelRates(tmp);
      assert.equal(Object.hasOwn(custom, ""), false);
      assert.equal(Object.hasOwn(custom, "__proto__"), false);
      const c = computeModelCost({
        model: "custom-model-v1",
        input: 500_000,
        cacheRead: 500_000,
        output: 100_000,
        implicitCachePct: 90,
        customRates: custom,
      });
      assert.equal(c.uncachedInput, 0);
      assert.equal(c.estImplicitCacheRead, 0);
      assert.equal(c.netUsd.toFixed(4), "0.9000");
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  it("projects 30-day monthly run-rate using 730 hours", () => {
    assert.equal(projectMonthlyUsd(24, 24), 730);
    assert.equal(projectMonthlyUsd(Number.NaN, 24), 0);
  });
});
