import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  aggregateTelemetry,
  escapeCsvCell,
  InvalidTimeWindowError,
  parseStrictCalendarDate,
  resolveTimeWindow,
  TelemetryService,
  telemetryToCsv,
} from "../src/core/telemetry.js";
import { CloudMonitoringClient, type ProjectRawMetrics } from "../src/core/monitoring.js";

describe("telemetry aggregator, time window validation, CSV safety & advisor", () => {
  it("separates cache_write_input, scales serviceruntime latency to ms, attributes multi-project AI Studio spend, and neutralizes CSV formulas", () => {
    const now = Date.parse("2026-06-01T12:00:00.000Z");
    const bucketIso = new Date(now - 3_600_000).toISOString();

    const rawA: ProjectRawMetrics = {
      project: "example-proj-a",
      tokenSeries: [
        {
          resource: { labels: { model_user_id: "gemini-2.5-pro" } },
          metric: { labels: { type: "input" } },
          points: [{ interval: { endTime: bucketIso }, value: { int64Value: "10000000" } }],
        },
        {
          resource: { labels: { model_user_id: "gemini-2.5-pro" } },
          metric: { labels: { type: "cache_write_input" } },
          points: [{ interval: { endTime: bucketIso }, value: { int64Value: "5000000" } }],
        },
        {
          resource: { labels: { model_user_id: "gemini-2.5-pro" } },
          metric: { labels: { type: "output" } },
          points: [{ interval: { endTime: bucketIso }, value: { int64Value: "1000000" } }],
        },
      ],
      invocationSeries: [
        {
          resource: { labels: { model_user_id: "gemini-2.5-pro" } },
          metric: { labels: { response_code: "200" } },
          points: [{ interval: { endTime: bucketIso }, value: { int64Value: "100" } }],
        },
        {
          resource: { labels: { model_user_id: "gemini-2.5-pro" } },
          metric: { labels: { response_code: "429" } },
          points: [{ interval: { endTime: bucketIso }, value: { int64Value: "20" } }],
        },
      ],
      ttftSeries: [],
      e2eSeries: [],
      aiStudioRequestSeries: [
        {
          metric: { labels: { response_code_class: "5xx" } },
          points: [{ interval: { endTime: bucketIso }, value: { int64Value: "4" } }],
        },
        {
          metric: { labels: { response_code: "200" } },
          points: [{ interval: { endTime: bucketIso }, value: { int64Value: "46" } }],
        },
      ],
      aiStudioLatencySeries: [
        {
          points: [
            {
              interval: { endTime: bucketIso },
              value: {
                distributionValue: {
                  bucketOptions: { explicitBuckets: { bounds: [0.5, 1.0, 2.0] } },
                  bucketCounts: [0, 10, 10],
                },
              },
            },
          ],
        },
      ],
      aiStudioOutputTokenSeries: [
        {
          metric: { labels: { model: "gemini-2.5-flash" } },
          points: [{ interval: { endTime: bucketIso }, value: { int64Value: "500000" } }],
        },
      ],
      aiStudioInputTokenSeries: [
        {
          metric: { labels: { model: "gemini-2.5-flash" } },
          points: [{ interval: { endTime: bucketIso }, value: { int64Value: "2000000" } }],
        },
      ],
      cloudRunRequestSeries: [
        {
          resource: { labels: { service_name: "demo-api", location: "us-central1" } },
          metric: { labels: { response_code_class: "2xx" } },
          points: [{ interval: { endTime: bucketIso }, value: { int64Value: "120" } }],
        },
      ],
      cloudRunInstanceSeries: [
        {
          resource: { labels: { service_name: "demo-api", location: "us-central1" } },
          points: [{ interval: { endTime: bucketIso }, value: { doubleValue: 72000 } }],
        },
      ],
      errors: [],
    };

    const rawB: ProjectRawMetrics = {
      project: "example-proj-b",
      tokenSeries: [],
      invocationSeries: [],
      ttftSeries: [],
      e2eSeries: [],
      aiStudioRequestSeries: [],
      aiStudioLatencySeries: [],
      aiStudioOutputTokenSeries: [
        {
          metric: { labels: { model: "gemini-2.5-flash" } },
          points: [{ interval: { endTime: bucketIso }, value: { int64Value: "500000" } }],
        },
      ],
      aiStudioInputTokenSeries: [],
      cloudRunRequestSeries: [],
      cloudRunInstanceSeries: [],
      errors: [],
    };

    const res = aggregateTelemetry({
      rawByProject: [rawA, rawB],
      projects: ["example-proj-a", "example-proj-b"],
      windowHours: 24,
      startMs: now - 24 * 3_600_000,
      endMs: now,
      alignSeconds: 3600,
      implicitCachePct: 90,
      creditGrantUsd: 10_000,
    });

    // cache_write_input (5M) must NOT be folded into uncached input (10M)
    assert.equal(res.models[0]?.uncachedInput, 10_000_000);
    assert.equal(res.models[0]?.cacheWrite, 5_000_000);

    // response_code_class="5xx" without response_code must classify as 5xx, NOT 2xx
    assert.equal(res.aiStudio.summary.req5xx, 4);
    assert.equal(res.aiStudio.summary.req2xx, 46);

    // serviceruntime latency bounds [0.5, 1.0, 2.0]s must scale to ms (~1000ms P50)
    assert.ok((res.aiStudio.summary.latencyP50Ms ?? 0) >= 900);

    // Both projects must receive their own AI Studio spend attribution
    const projA = res.projects.find((p) => p.project === "example-proj-a")!;
    const projB = res.projects.find((p) => p.project === "example-proj-b")!;
    assert.ok(projA.aiStudioNetUsd > 0);
    assert.ok(projB.aiStudioNetUsd > 0);

    // >5% 429 spike detection
    const proDiag = res.advisor.efficiencyLeaderboard.find((d) => d.model === "gemini-2.5-pro");
    assert.equal(proDiag?.flag, "spike-429");

    // CSV formula neutralization
    assert.equal(escapeCsvCell("=cmd|' /C calc'!A0"), "'=cmd|' /C calc'!A0");
    assert.equal(escapeCsvCell("+1+1"), "'+1+1");
    assert.equal(escapeCsvCell("a,b"), '"a,b"');

    const csv = telemetryToCsv(res);
    assert.ok(csv.includes("vertex,example-proj-a,gemini-2.5-pro"));
  });

  it("rejects invalid calendar dates, inverted ranges, and >90d windows", () => {
    assert.throws(() => parseStrictCalendarDate("2026-02-31", false), InvalidTimeWindowError);
    assert.throws(
      () => resolveTimeWindow({ startMs: Date.parse("2026-05-10T00:00:00Z"), endMs: Date.parse("2026-05-05T00:00:00Z") }),
      InvalidTimeWindowError
    );
    assert.throws(
      () => resolveTimeWindow({ startMs: Date.parse("2025-01-01T00:00:00Z"), endMs: Date.parse("2026-01-01T00:00:00Z") }),
      InvalidTimeWindowError
    );
  });

  it("isolates cache entries across distinct custom date ranges", async () => {
    let fetchCalls = 0;
    const mockClient = new CloudMonitoringClient({
      getToken: async () => "test-token",
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ timeSeries: [] }), { status: 200 });
      },
    });
    const service = new TelemetryService(mockClient);
    await service.getTelemetry({
      projects: ["example-proj-a"],
      startMs: Date.parse("2026-04-01T00:00:00Z"),
      endMs: Date.parse("2026-04-02T00:00:00Z"),
    });
    const afterFirst = fetchCalls;
    await service.getTelemetry({
      projects: ["example-proj-a"],
      startMs: Date.parse("2026-04-05T00:00:00Z"),
      endMs: Date.parse("2026-04-06T00:00:00Z"),
    });
    assert.ok(fetchCalls > afterFirst, "Distinct date ranges must not collide in cache");
  });
});
