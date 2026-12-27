#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, saveConfig, type MonitorConfig } from "./core/config.js";
import { formatSafeError, parseProjectList } from "./core/dlp.js";
import { MAX_WINDOW_HOURS, TelemetryService } from "./core/telemetry.js";
import { formatBudgetMarkdown } from "./harnesses/pi-extension.js";
import { startMonitorServer } from "./server/app.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(__dirname, "../package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const HELP_TEXT = `gemini-budget-monitor (gbm) — Real-time Google Cloud AI & Cloud Run Telemetry

Usage:
  gemini-budget-monitor [serve] [options]   Start the local or Cloud Run web dashboard
  gemini-budget-monitor report [options]    Print live terminal budget report (Markdown or --json)
  gemini-budget-monitor config [options]    Persist default projects & credit settings locally

Options:
  --projects <id1,id2>       Comma-separated Google Cloud project IDs (or GCP_BUDGET_PROJECTS env)
  --host <addr>              Bind host (default: 127.0.0.1; 0.0.0.0 on Cloud Run with passcode)
  --port <num>               Bind port (default: 8080)
  --hours <num>              Lookback window in hours for 'report' (default: 24, max: ${MAX_WINDOW_HOURS})
  --cache-pct <0..99>        Implicit prompt cache hit % estimator (default: 90)
  --credit-grant <usd>       Credit grant balance for runway tracker (default: 10000)
  --target-runway-days <n>   Target runway days for pace badge (default: 365)
  --models-file <path>       Custom local model pricing JSON (default: ~/.gemini-budget-monitor/models.json)
  --json                     Output raw JSON for 'report'
  -v, --version              Show package version
  -h, --help                 Show this help message
`;

export interface ParsedCliArgs {
  command: "serve" | "report" | "config" | "help" | "version";
  overrides: Partial<MonitorConfig>;
  hours: number;
  json: boolean;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  let idx = 0;
  let command: ParsedCliArgs["command"] = "serve";
  const first = argv[0];
  if (first === "serve" || first === "report" || first === "config") {
    command = first;
    idx = 1;
  } else if (first === "-h" || first === "--help" || first === "help") {
    return { command: "help", overrides: {}, hours: 24, json: false };
  } else if (first === "-v" || first === "--version") {
    return { command: "version", overrides: {}, hours: 24, json: false };
  }

  const overrides: Partial<MonitorConfig> = {};
  let hours = 24;
  let json = false;

  for (let i = idx; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const nextVal = (): string => {
      const v = argv[i + 1];
      if (!v || v.startsWith("-")) throw new Error(`Flag ${arg} requires a value.`);
      i += 1;
      return v;
    };

    switch (arg) {
      case "-h":
      case "--help":
        return { command: "help", overrides, hours, json };
      case "-v":
      case "--version":
        return { command: "version", overrides, hours, json };
      case "--projects":
        overrides.projects = parseProjectList(nextVal());
        break;
      case "--host":
        overrides.host = nextVal().trim();
        break;
      case "--port": {
        const p = Number(nextVal());
        if (!Number.isInteger(p) || p < 0 || p > 65535) throw new Error("--port must be 0..65535.");
        overrides.port = p;
        break;
      }
      case "--hours": {
        const h = Number(nextVal());
        if (!Number.isFinite(h) || h < 1 || h > MAX_WINDOW_HOURS) {
          throw new Error(`--hours must be 1..${MAX_WINDOW_HOURS}.`);
        }
        hours = h;
        break;
      }
      case "--cache-pct": {
        const c = Number(nextVal());
        if (!Number.isFinite(c) || c < 0 || c > 99) throw new Error("--cache-pct must be 0..99.");
        overrides.implicitCachePct = Math.round(c);
        break;
      }
      case "--credit-grant": {
        const g = Number(nextVal());
        if (!Number.isFinite(g) || g <= 0) throw new Error("--credit-grant must be > 0.");
        overrides.creditGrantUsd = g;
        break;
      }
      case "--target-runway-days": {
        const d = Number(nextVal());
        if (!Number.isFinite(d) || d < 1) throw new Error("--target-runway-days must be >= 1.");
        overrides.targetRunwayDays = Math.round(d);
        break;
      }
      case "--models-file":
        overrides.modelsFile = nextVal().trim();
        break;
      case "--json":
        json = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { command, overrides, hours, json };
}

function isDirectCliInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  }
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const parsed = parseCliArgs(argv);
  if (parsed.command === "help") {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (parsed.command === "version") {
    process.stdout.write(`gemini-budget-monitor v${readPackageVersion()}\n`);
    return;
  }

  if (parsed.command === "config") {
    const savedPath = saveConfig(parsed.overrides);
    const merged = loadConfig();
    process.stdout.write(
      `Saved configuration to ${savedPath}\nProjects: ${merged.projects.join(", ") || "(none)"}\n`
    );
    return;
  }

  const config = loadConfig({ overrides: parsed.overrides });

  if (parsed.command === "report") {
    if (config.projects.length === 0) {
      throw new Error(
        "No projects configured. Pass --projects your-gcp-project-id or set GCP_BUDGET_PROJECTS."
      );
    }
    const service = new TelemetryService();
    const data = await service.getTelemetry({
      projects: config.projects,
      hours: parsed.hours,
      implicitCachePct: config.implicitCachePct,
      creditGrantUsd: config.creditGrantUsd,
      targetRunwayDays: config.targetRunwayDays,
      modelsFile: config.modelsFile,
    });
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatBudgetMarkdown(data)}\n`);
    }
    return;
  }

  const running = await startMonitorServer({ config });
  process.stdout.write(
    `[gemini-budget-monitor] Dashboard live at ${running.baseUrl} ` +
      `(projects: ${config.projects.length > 0 ? config.projects.join(", ") : "none configured"}, ` +
      `auth: ${running.authRequired ? "passcode" : "loopback-local"})\n`
  );

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await running.close().catch(() => undefined);
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (isDirectCliInvocation()) {
  runCli().catch((err) => {
    process.stderr.write(`[gemini-budget-monitor] Error: ${formatSafeError(err)}\n`);
    process.exit(1);
  });
}
