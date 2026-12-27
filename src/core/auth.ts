import * as crypto from "node:crypto";

export const SESSION_COOKIE_NAME = "gbm_session";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function deriveSigningSecret(passcode: string | undefined, explicitSecret?: string): string {
  if (explicitSecret !== undefined) {
    const trimmed = explicitSecret.trim();
    if (trimmed.length > 0 && trimmed.length < 16) {
      throw new Error("BUDGET_SESSION_SECRET must be at least 16 characters long.");
    }
    if (trimmed.length >= 16) return trimmed;
  }
  if (passcode && passcode.trim().length > 0) {
    return crypto
      .createHash("sha256")
      .update(`gemini-budget-monitor:session:${passcode.trim()}`)
      .digest("hex");
  }
  return crypto.randomBytes(32).toString("hex");
}

export function verifyPasscode(candidate: string, expected: string): boolean {
  if (!candidate || !expected) return false;
  const a = crypto.createHash("sha256").update(candidate).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function createSessionToken(signingSecret: string, nowMs = Date.now()): string {
  const issuedAt = Math.floor(nowMs / 1000);
  const expiresAt = issuedAt + SESSION_TTL_SECONDS;
  const nonce = crypto.randomBytes(12).toString("hex");
  const payload = `v1.${issuedAt}.${expiresAt}.${nonce}`;
  const sig = crypto.createHmac("sha256", signingSecret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifySessionToken(
  token: string | undefined,
  signingSecret: string,
  nowMs = Date.now()
): boolean {
  if (!token || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 5 || parts[0] !== "v1") return false;
  const issuedAtStr = parts[1];
  const expiresAtStr = parts[2];
  const nonce = parts[3];
  const sig = parts[4];
  if (!issuedAtStr || !expiresAtStr || !nonce || !sig) return false;

  // Verify HMAC signature before trusting any embedded timestamp fields (MAC-then-check)
  const payload = `${parts[0]}.${issuedAtStr}.${expiresAtStr}.${nonce}`;
  const expectedSig = crypto
    .createHmac("sha256", signingSecret)
    .update(payload)
    .digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

  const issuedAt = Number(issuedAtStr);
  const expiresAt = Number(expiresAtStr);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt)) return false;
  if (issuedAt > nowSec + 60) return false;
  if (expiresAt - issuedAt > SESSION_TTL_SECONDS) return false;
  if (nowSec > expiresAt) return false;
  return true;
}

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key || FORBIDDEN_KEYS.has(key)) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      // Ignore malformed percent-encoding without crashing the HTTP server
      out[key] = val;
    }
  }
  return out;
}

export function buildSessionCookie(token: string, isSecure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (isSecure) attrs.push("Secure");
  return attrs.join("; ");
}

export function buildClearSessionCookie(isSecure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=0",
  ];
  if (isSecure) attrs.push("Secure");
  return attrs.join("; ");
}

export class LoginRateLimiter {
  private readonly attempts = new Map<string, number[]>();

  constructor(
    private readonly maxAttempts = 10,
    private readonly windowMs = 15 * 60_000,
    private readonly maxKeys = 4096
  ) {}

  private pruneExpired(nowMs: number): void {
    for (const [k, list] of this.attempts.entries()) {
      const fresh = list.filter((ts) => nowMs - ts < this.windowMs);
      if (fresh.length === 0) {
        this.attempts.delete(k);
      } else {
        this.attempts.set(k, fresh);
      }
    }
  }

  isBlocked(key: string, nowMs = Date.now()): boolean {
    const existing = this.attempts.get(key);
    if (!existing) return false;
    const fresh = existing.filter((ts) => nowMs - ts < this.windowMs);
    if (fresh.length === 0) {
      this.attempts.delete(key);
      return false;
    }
    this.attempts.set(key, fresh);
    return fresh.length >= this.maxAttempts;
  }

  recordFailure(key: string, nowMs = Date.now()): void {
    if (!this.attempts.has(key) && this.attempts.size >= this.maxKeys) {
      this.pruneExpired(nowMs);
      if (this.attempts.size >= this.maxKeys) {
        const oldestKey = this.attempts.keys().next().value;
        if (oldestKey !== undefined) this.attempts.delete(oldestKey);
      }
    }
    const fresh = (this.attempts.get(key) ?? []).filter((ts) => nowMs - ts < this.windowMs);
    fresh.push(nowMs);
    this.attempts.set(key, fresh);
  }

  reset(key: string): void {
    this.attempts.delete(key);
  }

  get trackedKeyCount(): number {
    return this.attempts.size;
  }
}
