import {
  DEFAULT_CREDIT_GRANT_USD,
  DEFAULT_IMPLICIT_CACHE_PCT,
  DEFAULT_TARGET_RUNWAY_DAYS,
} from "./config.js";
import { computeModelCost, type ModelRate } from "./pricing.js";
import type {
  AggregatedModelRow,
  AiStudioTelemetry,
  CloudRunServiceRow,
  CombinedModelRow,
  ModelProjectRow,
  TelemetrySummary,
  TimeSeriesBucket,
} from "./telemetry.js";

export interface CacheRunwayScenario {
  cacheHitPct: number;
  dailyBurnUsd: number;
  monthlyBurnUsd: number;
  runwayDaysOnGrant: number | null;
  monthlySavedVsZeroUsd: number;
}

export interface CreditRunwaySummary {
  defaultGrantUsd: number;
  targetRunwayDays: number;
  windowHours: number;
  dailyNetBurnUsd: number;
  dailyGrossBurnUsd: number;
  monthlyNetBurnUsd: number;
  monthlyGrossBurnUsd: number;
  dailyTargetBurnUsd: number;
  runwayDaysNetOnGrant: number | null;
  runwayDaysGrossOnGrant: number | null;
  projectedExhaustionDateNet: string | null;
  projectedExhaustionDateGross: string | null;
  paceStatus: "sustainable" | "elevated" | "exceeds_target";
  cacheScenarios: CacheRunwayScenario[];
}

export interface CostOptimizationRecommendation {
  id: string;
  priority: "high" | "medium" | "low";
  category:
    | "model-tiering"
    | "media-pipeline"
    | "cloud-run"
    | "api-consolidation"
    | "rate-limit"
    | "prompt-caching";
  target: string;
  title: string;
  detail: string;
  action: string;
  estMonthlySavingsUsd: number;
}

export type EfficiencyFlag = "spike-429" | "output-heavy" | "cache-opportunity" | "optimal";

export interface ModelEfficiencyDiagnostic {
  project: string;
  model: string;
  channel: "vertex" | "gemini-api";
  requests: number;
  errors429: number;
  rate429Pct: number;
  inputTokens: number;
  outputTokens: number;
  outputToInputRatio: number;
  effectiveCacheHitPct: number;
  netUsd: number;
  grossUsd: number;
  costPer1kReqsUsd: number;
  efficiencyScore: number;
  flag: EfficiencyFlag;
  engineeringFix: string;
}

export interface AnomalyAlert {
  id: string;
  severity: "critical" | "warning" | "info";
  type: "spend-spike" | "429-burst";
  timestampIso: string;
  title: string;
  detail: string;
  metricValue: string;
}

export interface CostAdvisorReport {
  creditRunway: CreditRunwaySummary;
  totalPotentialMonthlySavingsUsd: number;
  optimizedMonthlyNetBurnUsd: number;
  optimizedRunwayDaysOnGrant: number | null;
  recommendations: CostOptimizationRecommendation[];
  efficiencyLeaderboard: ModelEfficiencyDiagnostic[];
  anomalyAlerts: AnomalyAlert[];
}

const SCENARIO_PCTS = [0, 50, 75, 90, 95] as const;

export function buildCostAdvisorReport(params: {
  windowHours: number;
  nowMs?: number;
  grantUsd?: number;
  targetRunwayDays?: number;
  implicitCachePct?: number;
  customRates?: Record<string, ModelRate>;
  summary: TelemetrySummary;
  models: AggregatedModelRow[];
  modelProjectRows?: ModelProjectRow[];
  combinedModels: CombinedModelRow[];
  aiStudio: AiStudioTelemetry;
  cloudRunServices: CloudRunServiceRow[];
  timeSeries?: TimeSeriesBucket[];
}): CostAdvisorReport {
  const hours = Number.isFinite(params.windowHours) && params.windowHours >= 1 ? params.windowHours : 1;
  const nowMs = params.nowMs ?? Date.now();
  const grantUsd =
    params.grantUsd !== undefined && Number.isFinite(params.grantUsd) && params.grantUsd > 0
      ? params.grantUsd
      : DEFAULT_CREDIT_GRANT_USD;
  const targetDays =
    params.targetRunwayDays !== undefined &&
    Number.isFinite(params.targetRunwayDays) &&
    params.targetRunwayDays >= 1
      ? Math.round(params.targetRunwayDays)
      : DEFAULT_TARGET_RUNWAY_DAYS;
  const activeCachePct = Math.max(
    0,
    Math.min(99, params.implicitCachePct ?? DEFAULT_IMPLICIT_CACHE_PCT)
  );

  const dailyNetBurnUsd = (params.summary.combinedNetUsd / hours) * 24;
  const dailyGrossBurnUsd = (params.summary.combinedGrossUsd / hours) * 24;
  const monthlyNetBurnUsd = params.summary.combinedProjectedMonthlyNetUsd;
  const monthlyGrossBurnUsd = params.summary.combinedProjectedMonthlyGrossUsd;
  const dailyTargetBurnUsd = grantUsd / targetDays;

  const calcRunwayDays = (daily: number): number | null => {
    if (!Number.isFinite(daily) || daily <= 0.01) return null;
    return Math.min(9999, grantUsd / daily);
  };

  const calcExhaustDate = (days: number | null): string | null => {
    if (days === null || days >= 3650) return null;
    return new Date(nowMs + days * 86_400_000).toISOString();
  };

  const runwayDaysNetOnGrant = calcRunwayDays(dailyNetBurnUsd);
  const runwayDaysGrossOnGrant = calcRunwayDays(dailyGrossBurnUsd);

  const paceStatus: CreditRunwaySummary["paceStatus"] =
    dailyNetBurnUsd <= dailyTargetBurnUsd
      ? "sustainable"
      : dailyNetBurnUsd <= dailyTargetBurnUsd * 1.35
        ? "elevated"
        : "exceeds_target";

  const computeWindowSpendAtPct = (pct: number): number => {
    let total = 0;
    for (const m of params.models) {
      total += computeModelCost({
        model: m.model,
        input: m.input,
        cacheRead: m.cacheRead,
        output: m.output,
        implicitCachePct: pct,
        customRates: params.customRates,
      }).netUsd;
    }
    for (const g of params.aiStudio.costByModel) {
      total += computeModelCost({
        model: g.model,
        input: g.inputTokens,
        cacheRead: 0,
        output: g.outputTokens,
        implicitCachePct: pct,
        customRates: params.customRates,
      }).netUsd;
    }
    return total;
  };

  const zeroCacheMonthly = (computeWindowSpendAtPct(0) / hours) * 730;
  const cacheScenarios: CacheRunwayScenario[] = SCENARIO_PCTS.map((pct) => {
    const winUsd = computeWindowSpendAtPct(pct);
    const dailyBurnUsd = (winUsd / hours) * 24;
    const monthlyBurnUsd = (winUsd / hours) * 730;
    return {
      cacheHitPct: pct,
      dailyBurnUsd,
      monthlyBurnUsd,
      runwayDaysOnGrant: calcRunwayDays(dailyBurnUsd),
      monthlySavedVsZeroUsd: Math.max(0, zeroCacheMonthly - monthlyBurnUsd),
    };
  });

  const recommendations: CostOptimizationRecommendation[] = [];

  const frontierModels = params.combinedModels.filter(
    (m) => m.rate.tier === "frontier" || m.rate.tier === "partner"
  );
  const frontierNet = frontierModels.reduce((acc, m) => acc + m.netUsd, 0);
  if (frontierNet > 0) {
    const frontierMonthly = (frontierNet / hours) * 730;
    const estSave = frontierMonthly * 0.25;
    if (estSave >= 5) {
      const names = frontierModels
        .slice(0, 2)
        .map((m) => m.model)
        .join(", ");
      recommendations.push({
        id: "tier-frontier-to-flash",
        priority: estSave >= 150 ? "high" : "medium",
        category: "model-tiering",
        target: `${names} -> gemini-2.5-flash / gemini-2.5-flash-lite`,
        title: "Route Routine Workloads from Frontier Models to Flash / Flash-Lite",
        detail: `Frontier models (${names}) project to $${frontierMonthly.toFixed(0)}/mo net. Routing classification, extraction, and standard coding slices to gemini-2.5-flash or gemini-2.5-flash-lite can cut spend by ~25%.`,
        action: "Reserve Pro/frontier models for architecture & hard reasoning; default standard turns to Flash.",
        estMonthlySavingsUsd: estSave,
      });
    }
  }

  const idleServices = params.cloudRunServices.filter((s) => {
    const utilizationRatio = s.billableInstanceHours / hours;
    const reqPerHour = s.requests / hours;
    return utilizationRatio >= 0.45 && reqPerHour < 30;
  });
  if (idleServices.length > 0) {
    const estSave = idleServices.length * 24;
    const names = idleServices
      .slice(0, 4)
      .map((s) => s.service)
      .join(", ");
    recommendations.push({
      id: "cloudrun-scale-to-zero",
      priority: idleServices.length >= 2 ? "medium" : "low",
      category: "cloud-run",
      target: names,
      title: `Scale ${idleServices.length} Always-On Low-Traffic Cloud Run Service(s) to Zero`,
      detail: `${names} accrued ${idleServices
        .reduce((a, s) => a + s.billableInstanceHours, 0)
        .toFixed(1)} billable instance-hours over ${Math.round(hours)}h with light request volume.`,
      action: "gcloud run services update <service> --min-instances=0 --max-instances=5",
      estMonthlySavingsUsd: estSave,
    });
  }

  if (params.aiStudio.summary.estNetUsd > 0) {
    const studioMonthly = (params.aiStudio.summary.estNetUsd / hours) * 730;
    if (studioMonthly >= 10) {
      recommendations.push({
        id: "consolidate-aistudio-to-vertex",
        priority: studioMonthly >= 300 ? "high" : "medium",
        category: "api-consolidation",
        target: "generativelanguage.googleapis.com -> Vertex AI ADC",
        title: "Consolidate AI Studio API-Key Traffic onto Vertex AI ADC",
        detail: `$${studioMonthly.toFixed(0)}/mo projected spend flows via AI Studio API keys. Migrating to Vertex AI ADC unifies IAM governance, explicit context caching, and GCP credit eligibility.`,
        action: "Set GOOGLE_GENAI_USE_VERTEXAI=true and authenticate with workload identity / ADC.",
        estMonthlySavingsUsd: studioMonthly * 0.12,
      });
    }
  }

  if (params.summary.combinedTotal429 >= 10) {
    recommendations.push({
      id: "mitigate-429-throttling",
      priority: params.summary.rate429Pct >= 5 ? "high" : "low",
      category: "rate-limit",
      target: "Vertex AI / Gemini API",
      title: `Mitigate ${params.summary.combinedTotal429} HTTP 429 Throttled Requests`,
      detail: `Observed ${params.summary.combinedTotal429} HTTP 429 responses (${params.summary.rate429Pct.toFixed(1)}% on Vertex). Staggering parallel requests and adding jittered backoff prevents retry storms and prompt-cache eviction.`,
      action: "Apply truncated exponential backoff with jitter and cap concurrent workers per model quota.",
      estMonthlySavingsUsd: Math.max(8, monthlyNetBurnUsd * 0.04),
    });
  }

  const heavyModels = params.models.filter((m) => m.avgInputTokensPerReq >= 50_000 && m.requests >= 5);
  if (heavyModels.length > 0) {
    const spreadUsd = Math.max(0, cacheScenarios[0]!.monthlyBurnUsd - cacheScenarios[3]!.monthlyBurnUsd);
    if (spreadUsd >= 20) {
      const names = heavyModels
        .slice(0, 3)
        .map((m) => `${m.model} (${Math.round(m.avgInputTokensPerReq / 1000)}k/req)`)
        .join(", ");
      recommendations.push({
        id: "heavy-context-cache-ttl",
        priority: "medium",
        category: "prompt-caching",
        target: names,
        title: "Keep Long-Context System Prefixes Deterministic & Warm",
        detail: `High-context models (${names}) show a $${spreadUsd.toFixed(0)}/mo gap between 0% uncached ceiling and 90% cached net spend.`,
        action: "Pin static system/tool definitions at prefix index 0 and use explicit CachedContent for >100k static docs.",
        estMonthlySavingsUsd: Math.min(monthlyNetBurnUsd * 0.15, spreadUsd * 0.1),
      });
    }
  }

  recommendations.sort((a, b) => {
    const rank = { high: 3, medium: 2, low: 1 };
    return rank[b.priority] - rank[a.priority] || b.estMonthlySavingsUsd - a.estMonthlySavingsUsd;
  });

  const rawSavingsSum = recommendations.reduce((acc, r) => acc + r.estMonthlySavingsUsd, 0);
  const totalPotentialMonthlySavingsUsd = Math.min(monthlyNetBurnUsd * 0.55, rawSavingsSum);
  const optimizedMonthlyNetBurnUsd = Math.max(0, monthlyNetBurnUsd - totalPotentialMonthlySavingsUsd);
  const optimizedDailyBurn = optimizedMonthlyNetBurnUsd / (730 / 24);
  const optimizedRunwayDaysOnGrant = calcRunwayDays(optimizedDailyBurn);

  // Per-(project, model) efficiency leaderboard & >5% 429 diagnostics
  const efficiencyLeaderboard: ModelEfficiencyDiagnostic[] = [];
  const sourceRows: Array<{
    project: string;
    model: string;
    channel: "vertex" | "gemini-api";
    requests: number;
    errors429: number;
    rate429Pct: number;
    inputTokens: number;
    outputTokens: number;
    effectiveCacheHitPct: number;
    netUsd: number;
    grossUsd: number;
  }> = [];

  for (const r of params.modelProjectRows ?? []) {
    if (r.requests <= 0 && r.totalTokens <= 0) continue;
    sourceRows.push({
      project: r.project,
      model: r.model,
      channel: "vertex",
      requests: r.requests,
      errors429: r.errors429,
      rate429Pct: r.rate429Pct,
      inputTokens: r.uncachedInput + r.cacheRead,
      outputTokens: r.output,
      effectiveCacheHitPct: r.effectiveCacheHitPct,
      netUsd: r.netUsd,
      grossUsd: r.grossUsd,
    });
  }

  for (const g of params.aiStudio.costByModel ?? []) {
    if (g.totalTokens <= 0) continue;
    sourceRows.push({
      project: g.projects.join(", ") || "default",
      model: g.model,
      channel: "gemini-api",
      requests: 0,
      errors429: 0,
      rate429Pct: 0,
      inputTokens: g.inputTokens,
      outputTokens: g.outputTokens,
      effectiveCacheHitPct: g.isImplicitCacheEligible ? activeCachePct : 0,
      netUsd: g.estNetUsd,
      grossUsd: g.estGrossUsd,
    });
  }

  for (const r of sourceRows) {
    const outputToInputRatio =
      r.inputTokens > 0 ? Math.min(999, r.outputTokens / r.inputTokens) : r.outputTokens > 0 ? 99.9 : 0;
    const costPer1kReqsUsd = r.requests > 0 ? (r.netUsd / r.requests) * 1000 : r.netUsd;

    let flag: EfficiencyFlag = "optimal";
    if (r.rate429Pct > 5) {
      flag = "spike-429";
    } else if (outputToInputRatio >= 1.0 && r.outputTokens >= 1000) {
      flag = "output-heavy";
    } else if (r.inputTokens >= 500_000 && r.effectiveCacheHitPct < 50) {
      flag = "cache-opportunity";
    }

    let score = 100;
    if (r.rate429Pct > 0) score -= Math.min(48, r.rate429Pct * 1.15);
    if (outputToInputRatio > 1.0 && r.outputTokens >= 1000) {
      score -= Math.min(24, Math.log10(1 + outputToInputRatio) * 14);
    }
    if (r.inputTokens >= 500_000 && r.effectiveCacheHitPct < 75) {
      score -= Math.min(20, (75 - r.effectiveCacheHitPct) * 0.3);
    }
    const efficiencyScore = Math.max(5, Math.min(100, Math.round(score)));

    const ratioStr =
      r.inputTokens === 0
        ? "out-only"
        : outputToInputRatio >= 10
          ? `${outputToInputRatio.toFixed(0)}x`
          : `${outputToInputRatio.toFixed(1)}x`;

    let engineeringFix = "Healthy quota and token profile; maintain current routing and prefix caching.";
    if (flag === "spike-429") {
      engineeringFix = `429 spike (${r.rate429Pct.toFixed(1)}%): stagger parallel requests (>=2.5s), add jittered backoff, or route across regional/global endpoints.`;
    } else if (flag === "output-heavy") {
      engineeringFix = `High output/input ratio (${ratioStr}): cap maxOutputTokens and lower thinking budget on routine turns.`;
    } else if (flag === "cache-opportunity") {
      engineeringFix = "Low cache efficiency on heavy input: keep static system/tool prompts byte-identical at prefix index 0.";
    }

    efficiencyLeaderboard.push({
      project: r.project,
      model: r.model,
      channel: r.channel,
      requests: r.requests,
      errors429: r.errors429,
      rate429Pct: r.rate429Pct,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      outputToInputRatio,
      effectiveCacheHitPct: r.effectiveCacheHitPct,
      netUsd: r.netUsd,
      grossUsd: r.grossUsd,
      costPer1kReqsUsd,
      efficiencyScore,
      flag,
      engineeringFix,
    });
  }

  const flagOrder: Record<EfficiencyFlag, number> = {
    "spike-429": 4,
    "output-heavy": 3,
    "cache-opportunity": 2,
    optimal: 1,
  };
  efficiencyLeaderboard.sort(
    (a, b) => flagOrder[b.flag] - flagOrder[a.flag] || b.errors429 - a.errors429 || b.netUsd - a.netUsd
  );

  // Bucket spend spike & 429 burst anomaly alerting (joined strictly by timestamp ts)
  const anomalyAlerts: AnomalyAlert[] = [];
  const vSeries = params.timeSeries ?? [];
  const gByTs = new Map((params.aiStudio.timeSeries ?? []).map((b) => [b.ts, b]));

  if (vSeries.length > 0) {
    const combinedBuckets = vSeries.map((vb) => {
      const gb = gByTs.get(vb.ts);
      let topModel = "unknown";
      let topNet = 0;
      for (const [mName, sl] of Object.entries(vb.byModel)) {
        if (sl.netUsd > topNet) {
          topNet = sl.netUsd;
          topModel = mName;
        }
      }
      if (gb?.byModel) {
        for (const [mName, sl] of Object.entries(gb.byModel)) {
          if (sl.netUsd > topNet) {
            topNet = sl.netUsd;
            topModel = mName;
          }
        }
      }
      return {
        iso: vb.iso,
        netUsd: vb.totalNetUsd + (gb?.estNetUsd ?? 0),
        grossUsd: vb.totalGrossUsd + (gb?.estGrossUsd ?? 0),
        count429: vb.total429 + (gb?.req429 ?? 0),
        topModel,
      };
    });

    const active = combinedBuckets.filter((b) => b.netUsd > 0.05);
    if (active.length >= 2) {
      const avgNet = active.reduce((acc, b) => acc + b.netUsd, 0) / active.length;
      const peak = [...active].sort((a, b) => b.netUsd - a.netUsd)[0]!;
      const mult = avgNet > 0 ? peak.netUsd / avgNet : 1;
      if (peak.netUsd >= 5 && mult >= 1.8) {
        anomalyAlerts.push({
          id: "anomaly-spend-spike",
          severity: mult >= 3.0 ? "critical" : "warning",
          type: "spend-spike",
          timestampIso: peak.iso,
          title: `Peak Spend Spike (${mult.toFixed(1)}x Window Mean) Driven by ${peak.topModel}`,
          detail: `Bucket ending ${peak.iso.slice(0, 16).replace("T", " ")} UTC reached $${peak.netUsd.toFixed(2)} est. net vs $${avgNet.toFixed(2)} active average.`,
          metricValue: `$${peak.netUsd.toFixed(2)} (${mult.toFixed(1)}x)`,
        });
      }
    }

    const peak429 = [...combinedBuckets].sort((a, b) => b.count429 - a.count429)[0];
    if (peak429 && peak429.count429 >= 5) {
      anomalyAlerts.push({
        id: "anomaly-429-burst",
        severity: peak429.count429 >= 25 ? "critical" : "warning",
        type: "429-burst",
        timestampIso: peak429.iso,
        title: `HTTP 429 Quota Burst (${peak429.count429} Throttles in Single Bucket)`,
        detail: `Bucket ending ${peak429.iso.slice(0, 16).replace("T", " ")} UTC logged ${peak429.count429} HTTP 429 responses.`,
        metricValue: `${peak429.count429} 429s`,
      });
    }
  }

  for (const spike of efficiencyLeaderboard.filter((d) => d.flag === "spike-429").slice(0, 5)) {
    anomalyAlerts.push({
      id: `anomaly-model-429-${spike.project}-${spike.model}`,
      severity: spike.rate429Pct >= 20 ? "critical" : "warning",
      type: "429-burst",
      timestampIso: new Date(nowMs).toISOString(),
      title: `${spike.model} Exceeds 5% 429 Threshold (${spike.rate429Pct.toFixed(1)}%)`,
      detail: `${spike.errors429} of ${spike.requests} invocations throttled. ${spike.engineeringFix}`,
      metricValue: `${spike.rate429Pct.toFixed(1)}% 429`,
    });
  }

  return {
    creditRunway: {
      defaultGrantUsd: grantUsd,
      targetRunwayDays: targetDays,
      windowHours: hours,
      dailyNetBurnUsd,
      dailyGrossBurnUsd,
      monthlyNetBurnUsd,
      monthlyGrossBurnUsd,
      dailyTargetBurnUsd,
      runwayDaysNetOnGrant,
      runwayDaysGrossOnGrant,
      projectedExhaustionDateNet: calcExhaustDate(runwayDaysNetOnGrant),
      projectedExhaustionDateGross: calcExhaustDate(runwayDaysGrossOnGrant),
      paceStatus,
      cacheScenarios,
    },
    totalPotentialMonthlySavingsUsd,
    optimizedMonthlyNetBurnUsd,
    optimizedRunwayDaysOnGrant,
    recommendations,
    efficiencyLeaderboard,
    anomalyAlerts,
  };
}
