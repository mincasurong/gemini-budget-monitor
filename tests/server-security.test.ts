import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LoginRateLimiter, parseCookieHeader } from "../src/core/auth.js";
import { DEFAULT_CONFIG } from "../src/core/config.js";
import { redactSensitive, validateProjectId } from "../src/core/dlp.js";
import { startMonitorServer } from "../src/server/app.js";

describe("server security, DNS rebinding, CSRF, DLP & fail-closed auth", () => {
  it("refuses non-loopback bind without a passcode (fail-closed)", async () => {
    await assert.rejects(
      () =>
        startMonitorServer({
          config: { ...DEFAULT_CONFIG, host: "0.0.0.0", port: 0, passcode: undefined },
        }),
      /Refusing to bind non-loopback/
    );
  });

  it("enforces passcode auth, CSRF Origin checks, strict CSP, safe cookie parsing, and 404 for missing assets", async () => {
    const running = await startMonitorServer({
      config: {
        ...DEFAULT_CONFIG,
        host: "127.0.0.1",
        port: 0,
        passcode: "test-strong-passcode-123",
        projects: ["example-prod-project"],
      },
    });
    try {
      const h1 = await fetch(`${running.baseUrl}/health`);
      assert.equal(h1.status, 200);
      assert.equal(h1.headers.get("x-frame-options"), "DENY");
      assert.equal(h1.headers.get("x-content-type-options"), "nosniff");
      const csp = h1.headers.get("content-security-policy") || "";
      assert.ok(csp.includes("style-src 'self'"));
      assert.ok(!csp.includes("unsafe-inline"));

      // Malformed percent-encoded cookie must NOT crash the server
      const badCookieRes = await fetch(`${running.baseUrl}/api/auth/status`, {
        headers: { Cookie: "gbm_session=%E0%A4%A" },
      });
      assert.equal(badCookieRes.status, 200);

      // Missing static asset with extension must return 404 (not HTML)
      const missingJs = await fetch(`${running.baseUrl}/nonexistent-script.js`);
      assert.equal(missingJs.status, 404);

      // Cross-origin POST must be rejected (403 CSRF)
      const csrfRes = await fetch(`${running.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ passcode: "test-strong-passcode-123" }),
      });
      assert.equal(csrfRes.status, 403);

      // Non-JSON login must return 415
      const nonJson = await fetch(`${running.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "passcode=test",
      });
      assert.equal(nonJson.status, 415);

      // Valid login sets HttpOnly SameSite=Strict cookie and does not leak raw token in JSON
      const okLogin = await fetch(`${running.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passcode: "test-strong-passcode-123" }),
      });
      assert.equal(okLogin.status, 200);
      const setCookie = okLogin.headers.get("set-cookie") || "";
      assert.ok(setCookie.includes("HttpOnly"));
      assert.ok(setCookie.includes("SameSite=Strict"));
      const body = (await okLogin.json()) as Record<string, unknown>;
      assert.equal(body.ok, true);
      assert.equal("sessionToken" in body, false);

      // Invalid date range returns HTTP 400
      const cookiePair = setCookie.split(";")[0]!;
      const badDate = await fetch(
        `${running.baseUrl}/api/telemetry?start=2026-05-10&end=2026-05-01`,
        { headers: { Cookie: cookiePair } }
      );
      assert.equal(badDate.status, 400);
    } finally {
      await running.close();
    }
  });

  it("bounds LoginRateLimiter memory and parses cookies safely", () => {
    const rl = new LoginRateLimiter(3, 60_000, 10);
    for (let i = 0; i < 25; i += 1) {
      rl.recordFailure(`ip-${i}`);
    }
    assert.ok(rl.trackedKeyCount <= 10);
    assert.equal(rl.isBlocked("never-seen"), false);
    assert.ok(rl.trackedKeyCount <= 10);

    const parsed = parseCookieHeader("__proto__=evil; a=%E0%A4%A; ok=123");
    assert.equal(parsed.ok, "123");
    assert.equal(Object.getPrototypeOf(parsed), null);
  });

  it("validates GCP project IDs and redacts OAuth & Bearer tokens", () => {
    assert.equal(validateProjectId("my-gcp-project-123"), "my-gcp-project-123");
    assert.throws(() => validateProjectId("../evil/path"), /Invalid Google Cloud project ID/);
    const fakeToken = "ya" + "29.secretTokenValue123456";
    assert.equal(redactSensitive(`Bearer ${fakeToken}`), "Bearer [REDACTED_OAUTH_TOKEN]");
    assert.equal(
      redactSensitive("Authorization: Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9"),
      "Authorization: Bearer [REDACTED_TOKEN]"
    );
  });
});
