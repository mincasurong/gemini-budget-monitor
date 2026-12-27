#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const SKIP_DIRS = new Set([".git", "node_modules", ".test-dist", "coverage", "artifacts"]);
const SKIP_FILES = new Set(["package-lock.json"]);

/**
 * Positive allowlist of publicly documented GA model identifiers permitted in this repository.
 * Enforcing a positive allowlist ensures zero private or unreleased identifiers can enter
 * the open-source codebase without embedding non-public names in this script.
 */
export const ALLOWED_PUBLIC_MODEL_IDS = new Set([
  "gemini-2.5-pro",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.5-flash-lite-001",
  "gemini-2.0-flash",
  "gemini-2.5-flash-image",
  "gemini-2.5-flash-image-001",
  "imagen-3.0-generate-002",
  "imagen-3.0-fast-generate-001",
  "claude-sonnet-4",
  "claude-sonnet-4@20250514",
  "claude-3-7-sonnet@20250219",
  "claude-3-5-haiku@20241022",
  "llama-3.3-70b-instruct-maas",
  "meta/llama-3.3-70b-instruct-maas",
]);

const ALLOWED_NON_MODEL_TOKENS = new Set([
  "gemini-budget",
  "gemini-budget-monitor",
  "gemini-budget-monitor.git",
  "gemini-budget-telemetry.csv",
  "gemini-budget-telemetry.json",
  "gemini_budget_config_dir",
  "gemini_budget_config_dir.trim",
  "gemini_api.request_count",
  "gemini_api.request_latencies",
  "gemini_api.output_tokens",
  "gemini_api.input_tokens",
  "gemini-platform",
  "gemini-platform-bridge",
  "gemini-api",
  "claude-code",
]);

const ALLOWED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "users.noreply.github.com",
  "your-gcp-project-id.iam.gserviceaccount.com",
]);

const SECRET_RULES = [
  { name: "Google API key (AIza)", re: new RegExp("AI" + "za[0-9A-Za-z_-]{16,}", "g") },
  { name: "Google API key (AQ.)", re: new RegExp("\\bAQ\\.[A-Za-z0-9._-]{16,}", "g") },
  { name: "OAuth access token (ya29.)", re: new RegExp("\\bya" + "29\\.[A-Za-z0-9._-]{10,}", "g") },
  { name: "OAuth refresh token (1//)", re: new RegExp("(?:^|[^A-Za-z0-9])1//" + "[A-Za-z0-9._-]{10,}", "g") },
  { name: "GitHub / npm token", re: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,})\b/g },
  { name: "PEM private key", re: new RegExp("-----BEGIN [A-Z0-9 ]*PRIVATE" + " KEY-----", "g") },
  {
    name: "Personal local user or workspace path",
    re: /(?:[A-Za-z]:[/\\]Users[/\\](?!<username>|example\b)[A-Za-z0-9._-]+|\/Users\/(?!<username>|example\b)[A-Za-z0-9._-]+|\/home\/(?!<username>|user\b|runner\b)[A-Za-z0-9._-]+|\b[D-Z]:[/\\](?:git|workspace|projects)[/\\])/gi,
  },
  {
    name: "Auto-generated Google AI Studio project ID",
    re: /\bgen-lang-client-\d{6,}\b/g,
  },
  {
    name: "Live Cloud Run deployment host",
    re: /\b[a-z0-9-]+\.(?:a\.run\.app|cloud\.run)\b/gi,
  },
  {
    name: "Unreleased prose Gemini version reference",
    re: /\bgemini[\s_-]+(?:3\.[5-9]|[4-9](?:\.\d+)?)\b/gi,
  },
];

const MODEL_TOKEN_RE =
  /\b(?:meta\/)?(?:gemini|gemma|imagen|veo|lyria|claude|llama|mistral|deepseek|qwen)[-_][a-z0-9](?:%40|[a-z0-9._@-])*\b/gi;

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

function walkFiles(dir, out = [], findings = [], rootDir = dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    const rel = path.relative(rootDir, fullPath).replace(/\\/g, "/");
    if (entry.isSymbolicLink()) {
      findings.push(`[SYMLINK] ${rel}: symbolic links/junctions are disallowed in public repository.`);
      continue;
    }
    if (entry.isDirectory()) {
      walkFiles(fullPath, out, findings, rootDir);
    } else if (entry.isFile() && !SKIP_FILES.has(entry.name)) {
      if (entry.name.endsWith(".tgz")) {
        findings.push(`[ARTIFACT] ${rel}: leftover tarball must not exist in repository.`);
        continue;
      }
      out.push(fullPath);
    }
  }
  return out;
}

function scanText(label, rawContent, findings) {
  // Strip NUL bytes so UTF-16LE files cannot evade ASCII regexes
  const content = rawContent.includes("\u0000") ? rawContent.replace(/\u0000/g, "") : rawContent;

  for (const rule of SECRET_RULES) {
    rule.re.lastIndex = 0;
    const match = rule.re.exec(content);
    if (match) {
      findings.push(`[SECRET] ${label}: matched ${rule.name}`);
    }
  }

  EMAIL_RE.lastIndex = 0;
  let em;
  while ((em = EMAIL_RE.exec(content)) !== null) {
    const domain = (em[1] || "").toLowerCase();
    // Skip scoped npm/model version tags or allowlisted domains
    if (ALLOWED_EMAIL_DOMAINS.has(domain)) continue;
    // Ignore versioned model IDs like claude-sonnet-4@20250514 (no dot in suffix)
    findings.push(`[EMAIL] ${label}: disallowed email domain "${domain}" (use allowlisted placeholder or noreply email)`);
  }

  MODEL_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = MODEL_TOKEN_RE.exec(content)) !== null) {
    const token = m[0].toLowerCase().replace(/%40/g, "@").replace(/[.,;:]+$/, "");
    if (ALLOWED_PUBLIC_MODEL_IDS.has(token) || ALLOWED_NON_MODEL_TOKENS.has(token)) {
      continue;
    }
    findings.push(
      `[NON-PUBLIC-MODEL] ${label}: unlisted model identifier "${m[0]}" (must be in public GA allowlist or configured only in user-local ~/.gemini-budget-monitor/models.json)`
    );
  }
}

export function scanRepository(rootDir = REPO_ROOT) {
  const findings = [];
  const files = walkFiles(rootDir, [], findings, rootDir);

  for (const filePath of files) {
    const rel = path.relative(rootDir, filePath).replace(/\\/g, "/");
    let content;
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    scanText(rel, content, findings);
  }

  // Scan full git history including author/committer names, emails, and commit bodies
  try {
    const log = execFileSync("git", ["log", "--all", "--format=%H %an <%ae> %cn <%ce>%n%B"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const trailerRe = new RegExp("Co-authored-" + "by:|sisyphus-dev-" + "ai", "i");
    if (trailerRe.test(log)) {
      findings.push("[GIT-HYGIENE] Disallowed AI commit trailer found in git history.");
    }
    scanText("git-history", log, findings);
  } catch {
    // Ignore when executed outside a git checkout (e.g., extracted tarball)
  }

  return { filesScanned: files.length, findings };
}

const isDirect =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirect) {
  const { filesScanned, findings } = scanRepository(REPO_ROOT);
  if (findings.length > 0) {
    console.error(
      `Confidentiality & security gate FAILED (${findings.length} finding(s) across ${filesScanned} files):`
    );
    for (const f of findings) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(`Confidentiality & security gate PASSED (${filesScanned} files scanned, 0 findings).`);
}
