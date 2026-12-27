import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseProjectList, validateProjectId } from "./dlp.js";

export const DEFAULT_CONFIG_DIR_NAME = ".gemini-budget-monitor";
export const DEFAULT_IMPLICIT_CACHE_PCT = 90;
export const DEFAULT_CREDIT_GRANT_USD = 10_000;
export const DEFAULT_TARGET_RUNWAY_DAYS = 365;
export const CACHE_TTL_MS = 30_000;

export interface MonitorConfig {
  projects: string[];
  host: string;
  port: number;
  passcode?: string;
  sessionSecret?: string;
  implicitCachePct: number;
  creditGrantUsd: number;
  targetRunwayDays: number;
  modelsFile?: string;
}

export const DEFAULT_CONFIG: MonitorConfig = {
  projects: [],
  host: "127.0.0.1",
  port: 8080,
  implicitCachePct: DEFAULT_IMPLICIT_CACHE_PCT,
  creditGrantUsd: DEFAULT_CREDIT_GRANT_USD,
  targetRunwayDays: DEFAULT_TARGET_RUNWAY_DAYS,
};

export function resolveConfigDir(options: { configDir?: string; env?: NodeJS.ProcessEnv } = {}): string {
  if (options.configDir) return options.configDir;
  const env = options.env ?? process.env;
  if (env.GEMINI_BUDGET_CONFIG_DIR?.trim()) {
    return env.GEMINI_BUDGET_CONFIG_DIR.trim();
  }
  return path.join(os.homedir(), DEFAULT_CONFIG_DIR_NAME);
}

export function resolveConfigPath(options: { configDir?: string; env?: NodeJS.ProcessEnv } = {}): string {
  return path.join(resolveConfigDir(options), "config.json");
}

function readPersistedConfig(configPath: string): Partial<MonitorConfig> {
  if (!fs.existsSync(configPath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Partial<MonitorConfig> = {};

    if (Array.isArray(raw.projects)) {
      const valid: string[] = [];
      for (const item of raw.projects) {
        if (typeof item !== "string" || !item.trim()) continue;
        try {
          const id = validateProjectId(item);
          if (!valid.includes(id)) valid.push(id);
        } catch {
          // Skip invalid entry without discarding remaining persisted fields
        }
      }
      out.projects = valid;
    }

    if (typeof raw.host === "string" && raw.host.trim()) out.host = raw.host.trim();
    if (typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port >= 0 && raw.port <= 65535) {
      out.port = raw.port;
    }
    if (typeof raw.implicitCachePct === "number" && Number.isFinite(raw.implicitCachePct)) {
      out.implicitCachePct = Math.round(Math.max(0, Math.min(99, raw.implicitCachePct)));
    }
    if (typeof raw.creditGrantUsd === "number" && Number.isFinite(raw.creditGrantUsd) && raw.creditGrantUsd > 0) {
      out.creditGrantUsd = raw.creditGrantUsd;
    }
    if (
      typeof raw.targetRunwayDays === "number" &&
      Number.isFinite(raw.targetRunwayDays) &&
      raw.targetRunwayDays >= 1
    ) {
      out.targetRunwayDays = Math.round(raw.targetRunwayDays);
    }
    if (typeof raw.modelsFile === "string" && raw.modelsFile.trim()) {
      out.modelsFile = raw.modelsFile.trim();
    }
    return out;
  } catch {
    return {};
  }
}

export function loadConfig(
  options: {
    configDir?: string;
    env?: NodeJS.ProcessEnv;
    overrides?: Partial<MonitorConfig>;
  } = {}
): MonitorConfig {
  const env = options.env ?? process.env;
  const configPath = resolveConfigPath(options);
  const persisted = readPersistedConfig(configPath);

  const envProjectsRaw =
    env.GCP_BUDGET_PROJECTS?.trim() ||
    env.GOOGLE_CLOUD_PROJECT?.trim() ||
    env.GCLOUD_PROJECT?.trim() ||
    env.GCP_PROJECT?.trim() ||
    "";
  const envProjects = envProjectsRaw ? parseProjectList(envProjectsRaw) : undefined;

  const isCloudRun = Boolean(env.K_SERVICE);
  const envHost = env.HOST?.trim() || undefined;
  const host =
    options.overrides?.host?.trim() ||
    envHost ||
    persisted.host ||
    (isCloudRun ? "0.0.0.0" : DEFAULT_CONFIG.host);

  const parsedEnvPort = env.PORT?.trim() ? Number(env.PORT.trim()) : undefined;
  const validEnvPort =
    parsedEnvPort !== undefined &&
    Number.isInteger(parsedEnvPort) &&
    parsedEnvPort >= 0 &&
    parsedEnvPort <= 65535
      ? parsedEnvPort
      : undefined;
  const port = options.overrides?.port ?? validEnvPort ?? persisted.port ?? DEFAULT_CONFIG.port;

  const parsedCachePct = env.BUDGET_IMPLICIT_CACHE_PCT?.trim()
    ? Number(env.BUDGET_IMPLICIT_CACHE_PCT.trim())
    : undefined;
  const implicitCachePct = Math.round(
    Math.max(
      0,
      Math.min(
        99,
        options.overrides?.implicitCachePct ??
          (parsedCachePct !== undefined && Number.isFinite(parsedCachePct) ? parsedCachePct : undefined) ??
          persisted.implicitCachePct ??
          DEFAULT_CONFIG.implicitCachePct
      )
    )
  );

  const parsedCredit = env.BUDGET_CREDIT_GRANT_USD?.trim()
    ? Number(env.BUDGET_CREDIT_GRANT_USD.trim())
    : undefined;
  const creditGrantUsd =
    options.overrides?.creditGrantUsd ??
    (parsedCredit !== undefined && Number.isFinite(parsedCredit) && parsedCredit > 0 ? parsedCredit : undefined) ??
    persisted.creditGrantUsd ??
    DEFAULT_CONFIG.creditGrantUsd;

  const parsedRunway = env.BUDGET_TARGET_RUNWAY_DAYS?.trim()
    ? Number(env.BUDGET_TARGET_RUNWAY_DAYS.trim())
    : undefined;
  const targetRunwayDays =
    options.overrides?.targetRunwayDays ??
    (parsedRunway !== undefined && Number.isFinite(parsedRunway) && parsedRunway >= 1
      ? Math.round(parsedRunway)
      : undefined) ??
    persisted.targetRunwayDays ??
    DEFAULT_CONFIG.targetRunwayDays;

  const envModelsFile = env.BUDGET_MODELS_FILE?.trim() || undefined;

  return {
    projects: options.overrides?.projects ?? envProjects ?? persisted.projects ?? [],
    host,
    port,
    passcode: options.overrides?.passcode ?? (env.BUDGET_DASHBOARD_PASSCODE?.trim() || undefined),
    sessionSecret: options.overrides?.sessionSecret ?? (env.BUDGET_SESSION_SECRET?.trim() || undefined),
    implicitCachePct,
    creditGrantUsd,
    targetRunwayDays,
    modelsFile:
      options.overrides?.modelsFile?.trim() ||
      envModelsFile ||
      persisted.modelsFile ||
      path.join(resolveConfigDir(options), "models.json"),
  };
}

export function saveConfig(
  updates: Partial<MonitorConfig>,
  options: { configDir?: string; env?: NodeJS.ProcessEnv } = {}
): string {
  const dir = resolveConfigDir(options);
  const configPath = resolveConfigPath(options);
  const existing = readPersistedConfig(configPath);
  const sanitized: Partial<MonitorConfig> = {};

  if (updates.projects !== undefined) {
    sanitized.projects = updates.projects.map((p) => validateProjectId(p));
  }
  if (updates.host !== undefined && updates.host.trim()) {
    sanitized.host = updates.host.trim();
  }
  if (updates.port !== undefined) {
    if (!Number.isInteger(updates.port) || updates.port < 0 || updates.port > 65535) {
      throw new Error("Invalid port number (expected integer 0..65535).");
    }
    sanitized.port = updates.port;
  }
  if (updates.implicitCachePct !== undefined) {
    if (!Number.isFinite(updates.implicitCachePct)) {
      throw new Error("Invalid implicitCachePct.");
    }
    sanitized.implicitCachePct = Math.round(Math.max(0, Math.min(99, updates.implicitCachePct)));
  }
  if (updates.creditGrantUsd !== undefined) {
    if (!Number.isFinite(updates.creditGrantUsd) || updates.creditGrantUsd <= 0) {
      throw new Error("creditGrantUsd must be > 0.");
    }
    sanitized.creditGrantUsd = updates.creditGrantUsd;
  }
  if (updates.targetRunwayDays !== undefined) {
    if (!Number.isFinite(updates.targetRunwayDays) || updates.targetRunwayDays < 1) {
      throw new Error("targetRunwayDays must be >= 1.");
    }
    sanitized.targetRunwayDays = Math.round(updates.targetRunwayDays);
  }
  if (updates.modelsFile !== undefined && updates.modelsFile.trim()) {
    sanitized.modelsFile = updates.modelsFile.trim();
  }

  const next: Record<string, unknown> = {
    ...existing,
    ...sanitized,
  };
  delete next.passcode;
  delete next.sessionSecret;

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
    // Windows NTFS ignores POSIX chmod
  }
  return configPath;
}

export function isLoopbackHost(host: string): boolean {
  const norm = host.trim().toLowerCase();
  return norm === "127.0.0.1" || norm === "localhost" || norm === "::1";
}
