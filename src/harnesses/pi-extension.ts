import { loadConfig, saveConfig, type MonitorConfig } from "../core/config.js";
import { formatSafeError, parseProjectList } from "../core/dlp.js";
import { MAX_WINDOW_HOURS, TelemetryService, type TelemetryResponse } from "../core/telemetry.js";
import { startMonitorServer, type RunningMonitorServer } from "../server/app.js";

/**
 * Structural Pi ExtensionAPI subset so this package compiles standalone without bundling
 * Pi host packages in `dependencies`.
 */
export interface PiUiContext {
  notify(message: string, level?: "info" | "warning" | "error"): void;
}

export interface PiCommandContext {
  ui: PiUiContext;
}

export interface PiExtensionAPI {
  registerCommand(
    name: string,
    spec: {
      description: string;
      handler: (args: string, ctx: PiCommandContext) => Promise<void> | void;
    }
  ): void;
  registerTool?(spec: {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    parameters?: Record<string, unknown>;
    execute: (
      toolCallId: string,
      params: Record<string, unknown>
    ) => Promise<{
      content: Array<{ type: "text"; text: string }>;
      details?: Record<string, unknown>;
    }>;
  }): void;
  on?(event: string, handler: (...args: unknown[]) => unknown): void;
}

const BUDGET_HELP = [
  "Usage: /budget [hours | web | stop | help | setup <flags>]",
  "  /budget 24                                           Print 24h Markdown budget report",
  "  /budget web                                          Start local 127.0.0.1 web dashboard",
  "  /budget stop                                         Stop local web dashboard",
  "  /budget setup --projects p1,p2 [--credit-grant USD] [--target-runway-days N] [--cache-pct 0..99] [--models-file PATH]",
].join("\n");

export function formatBudgetMarkdown(data: TelemetryResponse): string {
  const s = data.summary;
  const rw = data.advisor.creditRunway;
  const fmtTok = (n: number) =>
    n >= 1e9
      ? `${(n / 1e9).toFixed(2)}B`
      : n >= 1e6
        ? `${(n / 1e6).toFixed(2)}M`
        : n >= 1e3
          ? `${(n / 1e3).toFixed(1)}K`
          : String(Math.round(n));

  const lines = [
    `# Google Cloud AI Budget Report (Last ${Math.round(data.meta.windowHours)}h)`,
    `- **Projects**: ${data.meta.projects.join(", ")}`,
    `- **Combined Est. Net (${data.meta.implicitCachePct}% cache)**: **$${s.combinedNetUsd.toFixed(2)}** (Gross Ceiling 0%: $${s.combinedGrossUsd.toFixed(2)}, Cache Saved: $${s.combinedCacheSavedUsd.toFixed(2)})`,
    `- **Projected Monthly Run-Rate**: $${s.combinedProjectedMonthlyNetUsd.toFixed(0)}/mo net ($${s.combinedProjectedMonthlyGrossUsd.toFixed(0)}/mo gross)`,
    `- **Tokens / Requests / 429s**: ${fmtTok(s.combinedTotalTokens)} tok | ${s.combinedTotalRequests.toLocaleString()} reqs | ${s.combinedTotal429.toLocaleString()} HTTP 429 (${s.rate429Pct.toFixed(1)}% Vertex)`,
    `- **Credit Runway ($${rw.defaultGrantUsd.toLocaleString()} grant)**: ${
      rw.runwayDaysNetOnGrant ? `${Math.round(rw.runwayDaysNetOnGrant)} days` : "No significant burn"
    } (${rw.paceStatus})`,
  ];

  if (data.meta.warnings.length > 0) {
    lines.push("", "## Warnings");
    for (const w of data.meta.warnings.slice(0, 6)) {
      lines.push(`- ${w}`);
    }
  }

  if (data.combinedModels.length > 0) {
    lines.push("", "## Top Models (Vertex AI + Gemini API)");
    lines.push("| Model | Tokens | Est. Net | Gross (0%) | Share |");
    lines.push("| :--- | ---: | ---: | ---: | ---: |");
    for (const m of data.combinedModels.slice(0, 8)) {
      lines.push(
        `| ${m.model} | ${fmtTok(m.totalTokens)} | $${m.netUsd.toFixed(2)} | $${m.grossUsd.toFixed(2)} | ${m.sharePct.toFixed(1)}% |`
      );
    }
  }

  const spikes = data.advisor.efficiencyLeaderboard.filter((d) => d.flag === "spike-429");
  if (spikes.length > 0) {
    lines.push("", "## >5% HTTP 429 Spike Diagnostics");
    for (const sp of spikes.slice(0, 5)) {
      lines.push(
        `- **${sp.model}** (${sp.project}): ${sp.rate429Pct.toFixed(1)}% (${sp.errors429} 429s) — ${sp.engineeringFix}`
      );
    }
  }

  if (data.cloudRunServices.length > 0) {
    lines.push("", "## Cloud Run Services");
    for (const c of data.cloudRunServices.slice(0, 8)) {
      lines.push(
        `- **${c.service}** (${c.project}/${c.location}): ${c.requests.toLocaleString()} reqs, ${c.errors5xx} 5xx, ${c.billableInstanceHours.toFixed(1)} inst-hrs`
      );
    }
  }

  return lines.join("\n");
}

export async function createGeminiBudgetPiExtension(
  pi: PiExtensionAPI,
  options: {
    configDir?: string;
    env?: NodeJS.ProcessEnv;
    telemetryService?: TelemetryService;
  } = {}
): Promise<void> {
  const telemetryService = options.telemetryService ?? new TelemetryService();
  let webServer: RunningMonitorServer | undefined;

  const getActiveConfig = (): MonitorConfig =>
    loadConfig({ configDir: options.configDir, env: options.env });

  const stopWebServer = async (): Promise<void> => {
    if (webServer) {
      await webServer.close().catch(() => undefined);
      webServer = undefined;
    }
  };

  pi.on?.("session_shutdown", stopWebServer);

  if (typeof pi.registerTool === "function") {
    pi.registerTool({
      name: "gcp_budget",
      label: "GCP AI Budget",
      description:
        "Query real-time Google Cloud Monitoring v3 telemetry for Vertex AI, Gemini API, and Cloud Run spend, token usage, 429 spike diagnostics, and credit runway.",
      promptSnippet:
        "Query live GCP Vertex AI, Gemini API, and Cloud Run spend, token burn, HTTP 429 rates, and credit runway",
      promptGuidelines: [
        "Use gcp_budget when inspecting live Google Cloud AI spend, token usage, HTTP 429 throttling, or Cloud Run request volume.",
      ],
      parameters: {
        type: "object",
        properties: {
          hours: {
            type: "number",
            description: `Lookback window in hours (default 24, max ${MAX_WINDOW_HOURS})`,
          },
          project: { type: "string", description: "Optional single GCP project ID filter" },
          includeCloudRun: { type: "boolean", description: "Include Cloud Run service traffic (default true)" },
        },
      },
      async execute(_toolCallId, params) {
        try {
          const cfg = getActiveConfig();
          const projects =
            typeof params.project === "string" && params.project.trim()
              ? parseProjectList(params.project)
              : cfg.projects;
          if (projects.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: "No Google Cloud projects configured. Run `/budget setup --projects your-gcp-project-id` or set `GCP_BUDGET_PROJECTS`.",
                },
              ],
            };
          }
          const rawHours = Number(params.hours);
          const hours =
            Number.isFinite(rawHours) && rawHours >= 1
              ? Math.min(MAX_WINDOW_HOURS, rawHours)
              : 24;
          const data = await telemetryService.getTelemetry({
            projects,
            hours,
            implicitCachePct: cfg.implicitCachePct,
            creditGrantUsd: cfg.creditGrantUsd,
            targetRunwayDays: cfg.targetRunwayDays,
            includeCloudRun: params.includeCloudRun !== false,
            modelsFile: cfg.modelsFile,
          });
          return {
            content: [{ type: "text", text: formatBudgetMarkdown(data) }],
            details: {
              combinedNetUsd: data.summary.combinedNetUsd,
              combinedGrossUsd: data.summary.combinedGrossUsd,
              combinedTotal429: data.summary.combinedTotal429,
              warnings: data.meta.warnings.length,
            },
          };
        } catch (err) {
          return {
            content: [{ type: "text", text: `GCP budget query error: ${formatSafeError(err)}` }],
          };
        }
      },
    });
  }

  pi.registerCommand("budget", {
    description:
      "Inspect live Google Cloud Vertex AI, Gemini API, and Cloud Run budget telemetry (`/budget [hours]`, `/budget web`, `/budget stop`, `/budget setup --projects id1,id2`).",
    async handler(args, ctx) {
      try {
        const tokens = args.trim().split(/\s+/).filter(Boolean);
        const sub = (tokens[0] || "").toLowerCase();

        if (sub === "help" || sub === "--help" || sub === "-h") {
          ctx.ui.notify(BUDGET_HELP, "info");
          return;
        }

        if (sub === "stop") {
          await stopWebServer();
          ctx.ui.notify("Stopped local Gemini Budget Monitor web dashboard.", "info");
          return;
        }

        if (sub === "setup") {
          const updates: Partial<MonitorConfig> = {};
          for (let i = 1; i < tokens.length; i += 1) {
            const flag = tokens[i]!;
            const nextVal = (): string => {
              const v = tokens[i + 1];
              if (!v || v.startsWith("--")) {
                throw new Error(`Flag ${flag} requires a value.`);
              }
              i += 1;
              return v;
            };
            switch (flag) {
              case "--projects":
                updates.projects = parseProjectList(nextVal());
                break;
              case "--credit-grant": {
                const n = Number(nextVal());
                if (!Number.isFinite(n) || n <= 0) throw new Error("--credit-grant must be > 0.");
                updates.creditGrantUsd = n;
                break;
              }
              case "--target-runway-days": {
                const n = Number(nextVal());
                if (!Number.isFinite(n) || n < 1) throw new Error("--target-runway-days must be >= 1.");
                updates.targetRunwayDays = Math.round(n);
                break;
              }
              case "--cache-pct": {
                const n = Number(nextVal());
                if (!Number.isFinite(n) || n < 0 || n > 99) throw new Error("--cache-pct must be 0..99.");
                updates.implicitCachePct = Math.round(n);
                break;
              }
              case "--models-file":
                updates.modelsFile = nextVal();
                break;
              default:
                throw new Error(
                  `Unknown setup flag "${flag}". Supported: --projects, --credit-grant, --target-runway-days, --cache-pct, --models-file.`
                );
            }
          }
          if (Object.keys(updates).length === 0) {
            ctx.ui.notify(BUDGET_HELP, "warning");
            return;
          }
          const savedPath = saveConfig(updates, { configDir: options.configDir, env: options.env });
          const cfg = getActiveConfig();
          // Restart running local dashboard so it picks up updated config
          if (webServer) {
            await stopWebServer();
            webServer = await startMonitorServer({
              config: { ...cfg, host: "127.0.0.1", port: 0 },
              telemetryService,
            });
          }
          ctx.ui.notify(
            `Saved gemini-budget-monitor config to ${savedPath}\nProjects: ${cfg.projects.join(", ") || "(none)"}`,
            "info"
          );
          return;
        }

        const cfg = getActiveConfig();
        if (sub === "web") {
          if (!webServer) {
            webServer = await startMonitorServer({
              config: { ...cfg, host: "127.0.0.1", port: 0 },
              telemetryService,
            });
          }
          ctx.ui.notify(`Gemini Budget Monitor dashboard running at ${webServer.baseUrl}`, "info");
          return;
        }

        if (cfg.projects.length === 0) {
          ctx.ui.notify(
            "No GCP projects configured. Run `/budget setup --projects your-gcp-project-id` or set GCP_BUDGET_PROJECTS.",
            "warning"
          );
          return;
        }

        let hours = 24;
        if (sub) {
          const parsedHours = Number(sub);
          if (!Number.isFinite(parsedHours) || parsedHours < 1 || parsedHours > MAX_WINDOW_HOURS) {
            ctx.ui.notify(`Unknown argument "${sub}".\n${BUDGET_HELP}`, "warning");
            return;
          }
          hours = parsedHours;
        }

        const data = await telemetryService.getTelemetry({
          projects: cfg.projects,
          hours,
          implicitCachePct: cfg.implicitCachePct,
          creditGrantUsd: cfg.creditGrantUsd,
          targetRunwayDays: cfg.targetRunwayDays,
          modelsFile: cfg.modelsFile,
        });
        ctx.ui.notify(formatBudgetMarkdown(data), "info");
      } catch (err) {
        ctx.ui.notify(`Budget monitor error: ${formatSafeError(err)}`, "error");
      }
    },
  });
}

export default async function geminiBudgetMonitorPiExtension(pi: PiExtensionAPI): Promise<void> {
  await createGeminiBudgetPiExtension(pi);
}
