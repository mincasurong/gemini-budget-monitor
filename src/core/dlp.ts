const GCP_PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

const SECRET_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: new RegExp("AI" + "za[0-9A-Za-z_-]{16,}", "g"), replacement: "[REDACTED_API_KEY]" },
  { re: /\bAQ\.[A-Za-z0-9._-]{16,}/g, replacement: "[REDACTED_API_KEY]" },
  { re: new RegExp("\\bya" + "29\\.[A-Za-z0-9._-]{10,}", "g"), replacement: "[REDACTED_OAUTH_TOKEN]" },
  {
    re: new RegExp("(\\b|[^A-Za-z0-9])1//" + "[A-Za-z0-9._-]{10,}", "g"),
    replacement: "$1[REDACTED_REFRESH_TOKEN]",
  },
  {
    re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
    replacement: "Bearer [REDACTED_TOKEN]",
  },
  {
    re: new RegExp(
      "-----BEGIN [A-Z0-9 ]*PRIVATE" + " KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE" + " KEY-----",
      "g"
    ),
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
];

export function redactSensitive(input: string): string {
  let out = input;
  for (const rule of SECRET_PATTERNS) {
    out = out.replace(rule.re, rule.replacement);
  }
  return out;
}

export function formatSafeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSensitive(raw).slice(0, 600);
}

export function validateProjectId(raw: string): string {
  const clean = raw.trim();
  if (!GCP_PROJECT_ID_RE.test(clean)) {
    throw new Error(
      `Invalid Google Cloud project ID "${clean}". Must be 6-30 lowercase letters, digits, or hyphens starting with a letter.`
    );
  }
  return clean;
}

export function parseProjectList(raw: string): string[] {
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const item of items) {
    const id = validateProjectId(item);
    if (!seen.has(id)) {
      seen.add(id);
      valid.push(id);
    }
  }
  return valid;
}
