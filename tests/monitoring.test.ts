import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CloudMonitoringClient } from "../src/core/monitoring.js";

describe("CloudMonitoringClient reliability & API correctness", () => {
  it("uses the correct Gemini API output token metric and total E2E latency filter", async () => {
    const filtersSeen: string[] = [];
    const client = new CloudMonitoringClient({
      getToken: async () => "mock-token",
      fetchImpl: async (input) => {
        const u = new URL(String(input));
        filtersSeen.push(u.searchParams.get("filter") || "");
        return new Response(JSON.stringify({ timeSeries: [] }), { status: 200 });
      },
    });

    await client.fetchProjectMetrics({
      project: "example-prod-project",
      startIso: "2026-04-01T00:00:00.000Z",
      endIso: "2026-04-02T00:00:00.000Z",
      alignSeconds: 3600,
      includeCloudRun: false,
    });

    assert.ok(
      filtersSeen.some((f) =>
        f.includes('metric.type="generativelanguage.googleapis.com/generate_content_usage_output_token_count"')
      )
    );
    assert.ok(
      filtersSeen.some((f) => f.includes('metric.labels.latency_type="total"'))
    );
  });

  it("retries transient HTTP 429 and reports pagination truncation warnings", async () => {
    let calls = 0;
    const warnings: string[] = [];
    const client = new CloudMonitoringClient({
      getToken: async () => "mock-token",
      maxPages: 2,
      maxRetries: 1,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          return new Response("rate limited", { status: 429 });
        }
        return new Response(
          JSON.stringify({ timeSeries: [{ points: [] }], nextPageToken: `page-${calls}` }),
          { status: 200 }
        );
      },
    });

    const series = await client.queryTimeSeries({
      project: "example-prod-project",
      filter: 'metric.type="run.googleapis.com/request_count"',
      startIso: "2026-04-01T00:00:00.000Z",
      endIso: "2026-04-02T00:00:00.000Z",
      alignSeconds: 3600,
      onWarning: (msg) => warnings.push(msg),
    });

    assert.equal(series.length, 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /pagination truncated/i);
  });
});
