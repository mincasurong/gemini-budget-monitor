import * as fs from "node:fs";
import { buildCostAdvisorReport, type CostAdvisorReport } from "./advisor.js";
import { CACHE_TTL_MS, DEFAULT_IMPLICIT_CACHE_PCT } from "./config.js";
import {
  CloudMonitoringClient,
  selectAlignmentPeriodSeconds,
  type MonitoringDistribution,
  type MonitoringPoint,
  type ProjectRawMetrics,
} from "./monitoring.js";
import {
  computeModelCost,
  getModelRate,
  loadUserModelRates,
  projectMonthlyUsd,
  type ModelRate,
} from "./pricing.js";

export const MAX_WINDOW_HOURS = 2160; // 90 days
const MAX_CACHE_ENTRIES = 64;
const FORCE_REFRESH_COOLDOWN_MS = 5_000;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export class InvalidTimeWindowError extends Error {
  readonly code = "invalid_time_window" as const;
}

export interface ValidatedTimeWindow {
  readonly startMs: number;
  readonly endMs: number;
  readonly windowHours: number;
  readonly alignSeconds: number;
  readonly isCustomRange: boolean;
}

export function parseStrictCalendarDate(raw: string | null | undefined, endOfDay: boolean): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!m) {
    throw new InvalidTimeWindowError(`Invalid date "${trimmed}". Expected YYYY-MM-DD.`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(
    Date.UTC(year, month - 1, day, endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0)
  );
  // Reject rolled-over dates like 2026-02-31
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    throw new InvalidTimeWindowError(`Invalid calendar date "${trimmed}".`);
  }
  return dt.getTime();
}

export function resolveTimeWindow(params: {
  hours?: number;
  startMs?: number;
  endMs?: number;
  nowMs?: number;
}): ValidatedTimeWindow {
  const nowMs = params.nowMs ?? Date.now();
  const isCustomRange = params.startMs !== undefined || params.endMs !== undefined;

  if (isCustomRange) {
    const rawEnd = params.endMs !== undefined ? params.endMs : nowMs;
    const rawStart = params.startMs !== undefined ? params.startMs : rawEnd - 24 * 3_600_000;
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) {
      throw new InvalidTimeWindowError("Custom start and end timestamps must be finite.");
    }
    const endMs = Math.min(rawEnd, nowMs);
    if (rawStart >= endMs) {
      throw new InvalidTimeWindowError("Start date must be strictly earlier than end date.");
    }
    const windowHours = (endMs - rawStart) / 3_600_000;
    if (windowHours > MAX_WINDOW_HOURS) {
      throw new InvalidTimeWindowError(`Date range exceeds maximum of 90 days (${MAX_WINDOW_HOURS}h).`);
    }
    const clampedHours = Math.max(1, windowHours);
    return {
      startMs: rawStart,
      endMs,
      windowHours: clampedHours,
      alignSeconds: selectAlignmentPeriodSeconds(clampedHours),
      isCustomRange: true,
    };
  }

  const rawHours = params.hours ?? 24;
  if (!Number.isFinite(rawHours) || rawHours < 1 || rawHours > MAX_WINDOW_HOURS) {
    throw new InvalidTimeWindowError(`Window hours must be between 1 and ${MAX_WINDOW_HOURS}.`);
  }
  const endMs = nowMs;
  const startMs = endMs - rawHours * 3_600_000;
  return {
    startMs,
    endMs,
    windowHours: rawHours,
    alignSeconds: selectAlignmentPeriodSeconds(rawHours),
    isCustomRange: false,
  };
}

export interface ModelProjectRow {
  project: string;
  model: string;
  rate: ModelRate;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  estImplicitCacheRead: number;
  output: number;
  totalTokens: number;
  requests: number;
  errors429: number;
  errors5xx: number;
  rate429Pct: number;
  grossUsd: number;
  netUsd: number;
  cacheSavedUsd: number;
  effectiveCacheHitPct: number;
  isImplicitCacheModel: boolean;
}

export interface AggregatedModelRow {
  model: string;
  projects: string[];
  rate: ModelRate;
  input: number;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  estImplicitCacheRead: number;
  output: number;
  totalTokens: number;
  requests: number;
  errors429: number;
  errors5xx: number;
  rate429Pct: number;
  avgInputTokensPerReq: number;
  avgOutputTokensPerReq: number;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  e2eP50Ms: number | null;
  e2eP95Ms: number | null;
  grossUsd: number;
  netUsd: number;
  cacheSavedUsd: number;
  effectiveCacheHitPct: number;
  isImplicitCacheModel: boolean;
  shareOfNetPct: number;
}

export interface ProjectSummaryRow {
  project: string;
  grossUsd: number;
  netUsd: number;
  cacheSavedUsd: number;
  totalTokens: number;
  requests: number;
  errors429: number;
  aiStudioRequests: number;
  aiStudioNetUsd: number;
  cloudRunRequests: number;
  cloudRunInstanceHours: number;
}

export interface CloudRunServiceRow {
  project: string;
  service: string;
  location: string;
  requests: number;
  errors5xx: number;
  billableInstanceHours: number;
}

export interface TimeSeriesBucket {
  ts: number;
  iso: string;
  totalGrossUsd: number;
  totalNetUsd: number;
  totalTokens: number;
  totalRequests: number;
  total429: number;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  e2eP50Ms: number | null;
  e2eP95Ms: number | null;
  byModel: Record<
    string,
    { input: number; cacheRead: number; output: number; grossUsd: number; netUsd: number }
  >;
}

export interface AiStudioModelCostRow {
  model: string;
  projects: string[];
  rate: ModelRate;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estGrossUsd: number;
  estNetUsd: number;
  estCacheSavedUsd: number;
  isImplicitCacheEligible: boolean;
}

export interface AiStudioTimeSeriesBucket {
  ts: number;
  iso: string;
  requests: number;
  req2xx: number;
  req429: number;
  reqOtherErr: number;
  inputTokens: number;
  outputTokens: number;
  estGrossUsd: number;
  estNetUsd: number;
  byModel: Record<string, { input: number; output: number; grossUsd: number; netUsd: number }>;
}

export interface AiStudioTelemetry {
  summary: {
    totalRequests: number;
    req2xx: number;
    req429: number;
    req5xx: number;
    rate429Pct: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalTokens: number;
    estGrossUsd: number;
    estNetUsd: number;
    estCacheSavedUsd: number;
    latencyP50Ms: number | null;
    latencyP95Ms: number | null;
  };
  costByModel: AiStudioModelCostRow[];
  timeSeries: AiStudioTimeSeriesBucket[];
}

export interface CombinedModelRow {
  model: string;
  projects: string[];
  rate: ModelRate;
  hasVertex: boolean;
  hasGeminiApi: boolean;
  totalInput: number;
  totalOutput: number;
  totalTokens: number;
  vertexNetUsd: number;
  geminiNetUsd: number;
  grossUsd: number;
  netUsd: number;
  sharePct: number;
}

export interface TelemetrySummary {
  totalGrossUsd: number;
  totalNetUsd: number;
  totalCacheSavedUsd: number;
  projectedMonthlyGrossUsd: number;
  projectedMonthlyNetUsd: number;
  totalUncachedInputTokens: number;
  totalExplicitCacheReadTokens: number;
  totalEstImplicitCacheTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  totalRequests: number;
  total429: number;
  total5xx: number;
  rate429Pct: number;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  e2eP50Ms: number | null;
  e2eP95Ms: number | null;
  avgRpm: number;
  peakRpm: number;
  avgTpm: number;
  peakTpm: number;
  combinedGrossUsd: number;
  combinedNetUsd: number;
  combinedCacheSavedUsd: number;
  combinedProjectedMonthlyGrossUsd: number;
  combinedProjectedMonthlyNetUsd: number;
  combinedTotalTokens: number;
  combinedTotalRequests: number;
  combinedTotal429: number;
  cloudRunTotalRequests: number;
  cloudRunTotalInstanceHours: number;
}

export interface TelemetryResponse {
  meta: {
    generatedAt: string;
    windowHours: number;
    startIso: string;
    endIso: string;
    alignSeconds: number;
    implicitCachePct: number;
    projects: string[];
    warnings: string[];
  };
  summary: TelemetrySummary;
  models: AggregatedModelRow[];
  modelProjectRows: ModelProjectRow[];
  combinedModels: CombinedModelRow[];
  projects: ProjectSummaryRow[];
  timeSeries: TimeSeriesBucket[];
  aiStudio: AiStudioTelemetry;
  cloudRunServices: CloudRunServiceRow[];
  advisor: CostAdvisorReport;
}

function pointValue(p: MonitoringPoint): number {
  if (p.value?.int64Value !== undefined) {
    const n = Number(p.value.int64Value);
    return Number.isFinite(n) ? n : 0;
  }
  if (p.value?.doubleValue !== undefined) {
    const n = Number(p.value.doubleValue);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function pointTs(p: MonitoringPoint): number | null {
  const iso = p.interval?.endTime || p.interval?.startTime;
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

interface HistogramAcc {
  bounds: number[];
  counts: number[];
  total: number;
}

function extractBounds(dist: MonitoringDistribution, scaleFactor = 1): number[] | null {
  const opts = dist.bucketOptions;
  if (!opts) return null;
  if (opts.explicitBuckets?.bounds?.length) {
    return opts.explicitBuckets.bounds.map((v) => Number(v) * scaleFactor);
  }
  if (opts.exponentialBuckets) {
    const n = Number(opts.exponentialBuckets.numFiniteBuckets ?? 0);
    const g = Number(opts.exponentialBuckets.growthFactor ?? 2);
    const scale = Number(opts.exponentialBuckets.scale ?? 1);
    if (n <= 0 || g <= 1 || scale <= 0) return null;
    const bounds: number[] = [];
    for (let i = 0; i <= n; i += 1) {
      bounds.push(scale * Math.pow(g, i) * scaleFactor);
    }
    return bounds;
  }
  if (opts.linearBuckets) {
    const n = Number(opts.linearBuckets.numFiniteBuckets ?? 0);
    const width = Number(opts.linearBuckets.width ?? 1);
    const offset = Number(opts.linearBuckets.offset ?? 0);
    if (n <= 0 || width <= 0) return null;
    const bounds: number[] = [];
    for (let i = 0; i <= n; i += 1) {
      bounds.push((offset + i * width) * scaleFactor);
    }
    return bounds;
  }
  return null;
}

function mergeDistribution(
  acc: HistogramAcc | undefined,
  dist: MonitoringDistribution,
  scaleFactor = 1
): HistogramAcc | undefined {
  const bounds = extractBounds(dist, scaleFactor);
  const rawCounts = dist.bucketCounts;
  if (!bounds || !Array.isArray(rawCounts) || rawCounts.length === 0) return acc;
  const nums = rawCounts.map((c) => {
    const n = Number(c);
    return Number.isFinite(n) && n > 0 ? n : 0;
  });
  const sum = nums.reduce((a, b) => a + b, 0);
  if (sum <= 0) return acc;

  if (!acc) {
    return { bounds, counts: nums, total: sum };
  }
  // Require exact boundary equality to prevent corrupting merged percentile math
  if (acc.bounds.length !== bounds.length || !acc.bounds.every((b, i) => b === bounds[i])) {
    return acc;
  }
  for (let i = 0; i < nums.length; i += 1) {
    acc.counts[i] = (acc.counts[i] ?? 0) + (nums[i] ?? 0);
  }
  acc.total += sum;
  return acc;
}

export function estimatePercentile(acc: HistogramAcc | undefined, pct: number): number | null {
  if (!acc || acc.total <= 0) return null;
  const target = acc.total * pct;
  let running = 0;
  for (let i = 0; i < acc.counts.length; i += 1) {
    const c = acc.counts[i] ?? 0;
    const prev = running;
    running += c;
    if (running >= target && c > 0) {
      const lower = i === 0 ? 0 : (acc.bounds[i - 1] ?? 0);
      const upper = acc.bounds[i] ?? lower * 1.5;
      const frac = Math.max(0, Math.min(1, (target - prev) / c));
      return lower + frac * (upper - lower);
    }
  }
  return acc.bounds[acc.bounds.length - 1] ?? null;
}

function cleanModelName(raw: string | undefined): string {
  if (!raw) return "unknown";
  const parts = raw.trim().split("/");
  const clean = (parts[parts.length - 1] || raw).trim().toLowerCase();
  if (!clean || FORBIDDEN_KEYS.has(clean)) return "unknown";
  return clean;
}

export function escapeCsvCell(val: unknown): string {
  let str = String(val ?? "");
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function aggregateTelemetry(params: {
  rawByProject: ProjectRawMetrics[];
  projects: string[];
  windowHours: number;
  startMs: number;
  endMs: number;
  alignSeconds: number;
  implicitCachePct?: number;
  creditGrantUsd?: number;
  targetRunwayDays?: number;
  customRates?: Record<string, ModelRate>;
}): TelemetryResponse {
  const implicitPct = Math.round(
    Math.max(0, Math.min(99, params.implicitCachePct ?? DEFAULT_IMPLICIT_CACHE_PCT))
  );
  const alignMs = Math.max(60_000, params.alignSeconds * 1000);
  const warnings: string[] = [];
  const fallbackModels = new Set<string>();

  const mpMap = new Map<
    string,
    {
      project: string;
      model: string;
      input: number;
      cacheRead: number;
      cacheWrite: number;
      output: number;
      requests: number;
      errors429: number;
      errors5xx: number;
    }
  >();

  const getMp = (project: string, model: string) => {
    const k = `${project}::${model}`;
    let row = mpMap.get(k);
    if (!row) {
      row = {
        project,
        model,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        requests: 0,
        errors429: 0,
        errors5xx: 0,
      };
      mpMap.set(k, row);
    }
    return row;
  };

  const bucketMap = new Map<
    number,
    {
      ts: number;
      requests: number;
      errors429: number;
      ttft?: HistogramAcc;
      e2e?: HistogramAcc;
      byModel: Map<string, { input: number; cacheRead: number; output: number }>;
    }
  >();

  const alignTs = (ms: number) => Math.floor(ms / alignMs) * alignMs;
  const firstBucket = alignTs(params.startMs);
  const lastBucket = alignTs(params.endMs);
  // Bounded safety guard against pathological inputs
  const maxBuckets = Math.min(2500, Math.max(1, Math.floor((lastBucket - firstBucket) / alignMs) + 1));
  for (let i = 0; i < maxBuckets; i += 1) {
    const ts = firstBucket + i * alignMs;
    bucketMap.set(ts, { ts, requests: 0, errors429: 0, byModel: new Map() });
  }
  const inWindow = (ms: number | null): ms is number =>
    ms !== null && ms >= params.startMs - alignMs && ms <= params.endMs + alignMs;

  const getBucket = (ms: number) => {
    const ts = alignTs(ms);
    let b = bucketMap.get(ts);
    if (!b) {
      b = { ts, requests: 0, errors429: 0, byModel: new Map() };
      bucketMap.set(ts, b);
    }
    return b;
  };

  const ttftByModel = new Map<string, HistogramAcc>();
  const e2eByModel = new Map<string, HistogramAcc>();
  let globalTtft: HistogramAcc | undefined;
  let globalE2e: HistogramAcc | undefined;

  // AI Studio accumulators (per-(project, model) for exact multi-project attribution)
  let asTotalReq = 0;
  let as2xx = 0;
  let as429 = 0;
  let as5xx = 0;
  let asLatency: HistogramAcc | undefined;
  const asReqByProject = new Map<string, number>();
  const asModelProjMap = new Map<string, { project: string; model: string; input: number; output: number }>();
  const getAsMp = (project: string, model: string) => {
    const k = `${project}::${model}`;
    let row = asModelProjMap.get(k);
    if (!row) {
      row = { project, model, input: 0, output: 0 };
      asModelProjMap.set(k, row);
    }
    return row;
  };

  const asBucketMap = new Map<
    number,
    {
      ts: number;
      requests: number;
      req2xx: number;
      req429: number;
      reqOtherErr: number;
      byModel: Map<string, { input: number; output: number }>;
    }
  >();
  for (let i = 0; i < maxBuckets; i += 1) {
    const ts = firstBucket + i * alignMs;
    asBucketMap.set(ts, { ts, requests: 0, req2xx: 0, req429: 0, reqOtherErr: 0, byModel: new Map() });
  }
  const getAsBucket = (ms: number) => {
    const ts = alignTs(ms);
    let b = asBucketMap.get(ts);
    if (!b) {
      b = { ts, requests: 0, req2xx: 0, req429: 0, reqOtherErr: 0, byModel: new Map() };
      asBucketMap.set(ts, b);
    }
    return b;
  };

  const crMap = new Map<string, CloudRunServiceRow>();
  const getCr = (project: string, service: string, location: string) => {
    const k = `${project}::${service}::${location}`;
    let row = crMap.get(k);
    if (!row) {
      row = { project, service, location, requests: 0, errors5xx: 0, billableInstanceHours: 0 };
      crMap.set(k, row);
    }
    return row;
  };

  for (const raw of params.rawByProject) {
    warnings.push(...raw.errors);

    // 1. Vertex AI tokens (explicitly separates cache_write_input from uncached input)
    for (const ts of raw.tokenSeries) {
      const model = cleanModelName(ts.resource?.labels?.model_user_id || ts.metric?.labels?.model_user_id);
      const tokenType = (ts.metric?.labels?.type || "input").toLowerCase();
      const mp = getMp(raw.project, model);

      for (const p of ts.points ?? []) {
        const val = pointValue(p);
        const ms = pointTs(p);
        if (val <= 0 || !inWindow(ms)) continue;
        const b = getBucket(ms);
        let bm = b.byModel.get(model);
        if (!bm) {
          bm = { input: 0, cacheRead: 0, output: 0 };
          b.byModel.set(model, bm);
        }
        if (tokenType.includes("cache_read")) {
          mp.cacheRead += val;
          bm.cacheRead += val;
        } else if (tokenType.includes("cache_write")) {
          mp.cacheWrite += val;
        } else if (tokenType.includes("output") || tokenType.includes("thought")) {
          mp.output += val;
          bm.output += val;
        } else if (tokenType.includes("input")) {
          mp.input += val;
          bm.input += val;
        }
      }
    }

    // 2. Vertex AI invocations
    for (const ts of raw.invocationSeries) {
      const model = cleanModelName(ts.resource?.labels?.model_user_id || ts.metric?.labels?.model_user_id);
      const code = String(ts.metric?.labels?.response_code || "");
      const mp = getMp(raw.project, model);
      const is429 = code === "429" || code.toUpperCase() === "RESOURCE_EXHAUSTED";
      const is5xx =
        code.startsWith("5") ||
        code.toUpperCase() === "INTERNAL" ||
        code.toUpperCase() === "UNAVAILABLE";

      for (const p of ts.points ?? []) {
        const val = pointValue(p);
        const ms = pointTs(p);
        if (val <= 0 || !inWindow(ms)) continue;
        mp.requests += val;
        if (is429) mp.errors429 += val;
        if (is5xx) mp.errors5xx += val;
        const b = getBucket(ms);
        b.requests += val;
        if (is429) b.errors429 += val;
      }
    }

    // 3. Vertex AI latencies (reported in milliseconds)
    for (const ts of raw.ttftSeries) {
      const model = cleanModelName(ts.resource?.labels?.model_user_id);
      for (const p of ts.points ?? []) {
        const dist = p.value?.distributionValue;
        const ms = pointTs(p);
        if (!dist || !inWindow(ms)) continue;
        globalTtft = mergeDistribution(globalTtft, dist, 1);
        const mAcc = mergeDistribution(ttftByModel.get(model), dist, 1);
        if (mAcc) ttftByModel.set(model, mAcc);
        const b = getBucket(ms);
        b.ttft = mergeDistribution(b.ttft, dist, 1);
      }
    }
    for (const ts of raw.e2eSeries) {
      const model = cleanModelName(ts.resource?.labels?.model_user_id);
      for (const p of ts.points ?? []) {
        const dist = p.value?.distributionValue;
        const ms = pointTs(p);
        if (!dist || !inWindow(ms)) continue;
        globalE2e = mergeDistribution(globalE2e, dist, 1);
        const mAcc = mergeDistribution(e2eByModel.get(model), dist, 1);
        if (mAcc) e2eByModel.set(model, mAcc);
        const b = getBucket(ms);
        b.e2e = mergeDistribution(b.e2e, dist, 1);
      }
    }

    // 4. Gemini API / AI Studio requests & latency (serviceruntime latencies are in seconds -> scale ×1000 to ms)
    for (const ts of raw.aiStudioRequestSeries) {
      const code = String(ts.metric?.labels?.response_code || "");
      const cls = String(ts.metric?.labels?.response_code_class || "");
      for (const p of ts.points ?? []) {
        const val = pointValue(p);
        const ms = pointTs(p);
        if (val <= 0 || !inWindow(ms)) continue;
        asTotalReq += val;
        asReqByProject.set(raw.project, (asReqByProject.get(raw.project) ?? 0) + val);
        const b = getAsBucket(ms);
        b.requests += val;
        if (code === "429") {
          as429 += val;
          b.req429 += val;
        } else if (code.startsWith("5") || cls === "5xx") {
          as5xx += val;
          b.reqOtherErr += val;
        } else if (code.startsWith("2") || cls === "2xx") {
          as2xx += val;
          b.req2xx += val;
        } else {
          b.reqOtherErr += val;
        }
      }
    }

    for (const ts of raw.aiStudioLatencySeries) {
      for (const p of ts.points ?? []) {
        const dist = p.value?.distributionValue;
        const ms = pointTs(p);
        if (dist && inWindow(ms)) {
          asLatency = mergeDistribution(asLatency, dist, 1000);
        }
      }
    }

    // 5. Gemini API / AI Studio tokens (input + output, tracked per (project, model))
    for (const ts of raw.aiStudioOutputTokenSeries) {
      const model = cleanModelName(ts.metric?.labels?.model || ts.resource?.labels?.model);
      const mp = getAsMp(raw.project, model);
      for (const p of ts.points ?? []) {
        const val = pointValue(p);
        const ms = pointTs(p);
        if (val <= 0 || !inWindow(ms)) continue;
        mp.output += val;
        const b = getAsBucket(ms);
        let bm = b.byModel.get(model);
        if (!bm) {
          bm = { input: 0, output: 0 };
          b.byModel.set(model, bm);
        }
        bm.output += val;
      }
    }

    for (const ts of raw.aiStudioInputTokenSeries) {
      const model = cleanModelName(ts.metric?.labels?.model || ts.resource?.labels?.model);
      const mp = getAsMp(raw.project, model);
      for (const p of ts.points ?? []) {
        const val = pointValue(p);
        const ms = pointTs(p);
        if (val <= 0 || !inWindow(ms)) continue;
        mp.input += val;
        const b = getAsBucket(ms);
        let bm = b.byModel.get(model);
        if (!bm) {
          bm = { input: 0, output: 0 };
          b.byModel.set(model, bm);
        }
        bm.input += val;
      }
    }

    // 6. Cloud Run services
    for (const ts of raw.cloudRunRequestSeries) {
      const svc = ts.resource?.labels?.service_name || "unknown";
      const loc = ts.resource?.labels?.location || "unknown";
      const cls = String(ts.metric?.labels?.response_code_class || "");
      const row = getCr(raw.project, svc, loc);
      for (const p of ts.points ?? []) {
        const val = pointValue(p);
        const ms = pointTs(p);
        if (val <= 0 || !inWindow(ms)) continue;
        row.requests += val;
        if (cls === "5xx") row.errors5xx += val;
      }
    }

    for (const ts of raw.cloudRunInstanceSeries) {
      const svc = ts.resource?.labels?.service_name || "unknown";
      const loc = ts.resource?.labels?.location || "unknown";
      const row = getCr(raw.project, svc, loc);
      for (const p of ts.points ?? []) {
        const sec = pointValue(p);
        const ms = pointTs(p);
        if (sec > 0 && inWindow(ms)) row.billableInstanceHours += sec / 3600;
      }
    }
  }

  // Build ModelProjectRows & AggregatedModelRows
  const modelProjectRows: ModelProjectRow[] = [];
  const aggModelMap = new Map<
    string,
    {
      projects: Set<string>;
      input: number;
      cacheRead: number;
      cacheWrite: number;
      output: number;
      requests: number;
      errors429: number;
      errors5xx: number;
    }
  >();

  for (const mp of mpMap.values()) {
    const cost = computeModelCost({
      model: mp.model,
      input: mp.input,
      cacheRead: mp.cacheRead,
      output: mp.output,
      implicitCachePct: implicitPct,
      customRates: params.customRates,
    });
    if (cost.rate.tier === "unknown") fallbackModels.add(mp.model);

    modelProjectRows.push({
      project: mp.project,
      model: mp.model,
      rate: cost.rate,
      uncachedInput: cost.uncachedInput,
      cacheRead: cost.explicitCacheRead,
      cacheWrite: mp.cacheWrite,
      estImplicitCacheRead: cost.estImplicitCacheRead,
      output: cost.output,
      totalTokens: cost.totalTokens,
      requests: mp.requests,
      errors429: mp.errors429,
      errors5xx: mp.errors5xx,
      rate429Pct: mp.requests > 0 ? (mp.errors429 / mp.requests) * 100 : 0,
      grossUsd: cost.grossUsd,
      netUsd: cost.netUsd,
      cacheSavedUsd: cost.cacheSavedUsd,
      effectiveCacheHitPct: cost.effectiveCacheHitPct,
      isImplicitCacheModel: cost.isImplicitCacheModel,
    });

    let agg = aggModelMap.get(mp.model);
    if (!agg) {
      agg = {
        projects: new Set(),
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        requests: 0,
        errors429: 0,
        errors5xx: 0,
      };
      aggModelMap.set(mp.model, agg);
    }
    agg.projects.add(mp.project);
    agg.input += mp.input;
    agg.cacheRead += mp.cacheRead;
    agg.cacheWrite += mp.cacheWrite;
    agg.output += mp.output;
    agg.requests += mp.requests;
    agg.errors429 += mp.errors429;
    agg.errors5xx += mp.errors5xx;
  }

  modelProjectRows.sort((a, b) => b.netUsd - a.netUsd || b.totalTokens - a.totalTokens);

  let totalGrossUsd = 0;
  let totalNetUsd = 0;
  let totalCacheSavedUsd = 0;
  let totalUncachedInputTokens = 0;
  let totalExplicitCacheReadTokens = 0;
  let totalEstImplicitCacheTokens = 0;
  let totalOutputTokens = 0;
  let totalRequests = 0;
  let total429 = 0;
  let total5xx = 0;

  const models: AggregatedModelRow[] = [];
  for (const [model, agg] of aggModelMap.entries()) {
    const cost = computeModelCost({
      model,
      input: agg.input,
      cacheRead: agg.cacheRead,
      output: agg.output,
      implicitCachePct: implicitPct,
      customRates: params.customRates,
    });
    totalGrossUsd += cost.grossUsd;
    totalNetUsd += cost.netUsd;
    totalCacheSavedUsd += cost.cacheSavedUsd;
    totalUncachedInputTokens += cost.uncachedInput;
    totalExplicitCacheReadTokens += cost.explicitCacheRead;
    totalEstImplicitCacheTokens += cost.estImplicitCacheRead;
    totalOutputTokens += cost.output;
    totalRequests += agg.requests;
    total429 += agg.errors429;
    total5xx += agg.errors5xx;

    const denomReqs = Math.max(0, agg.requests - agg.errors429 - agg.errors5xx) || agg.requests;
    models.push({
      model,
      projects: [...agg.projects].sort(),
      rate: cost.rate,
      input: agg.input,
      uncachedInput: cost.uncachedInput,
      cacheRead: cost.explicitCacheRead,
      cacheWrite: agg.cacheWrite,
      estImplicitCacheRead: cost.estImplicitCacheRead,
      output: cost.output,
      totalTokens: cost.totalTokens,
      requests: agg.requests,
      errors429: agg.errors429,
      errors5xx: agg.errors5xx,
      rate429Pct: agg.requests > 0 ? (agg.errors429 / agg.requests) * 100 : 0,
      avgInputTokensPerReq: denomReqs > 0 ? (cost.uncachedInput + cost.explicitCacheRead) / denomReqs : 0,
      avgOutputTokensPerReq: denomReqs > 0 ? cost.output / denomReqs : 0,
      ttftP50Ms: estimatePercentile(ttftByModel.get(model), 0.5),
      ttftP95Ms: estimatePercentile(ttftByModel.get(model), 0.95),
      e2eP50Ms: estimatePercentile(e2eByModel.get(model), 0.5),
      e2eP95Ms: estimatePercentile(e2eByModel.get(model), 0.95),
      grossUsd: cost.grossUsd,
      netUsd: cost.netUsd,
      cacheSavedUsd: cost.cacheSavedUsd,
      effectiveCacheHitPct: cost.effectiveCacheHitPct,
      isImplicitCacheModel: cost.isImplicitCacheModel,
      shareOfNetPct: 0,
    });
  }

  for (const m of models) {
    m.shareOfNetPct = totalNetUsd > 0 ? (m.netUsd / totalNetUsd) * 100 : 0;
  }
  models.sort((a, b) => b.netUsd - a.netUsd || b.totalTokens - a.totalTokens);

  const alignMinutes = Math.max(1, params.alignSeconds / 60);
  let peakRpm = 0;
  let peakTpm = 0;
  const timeSeries: TimeSeriesBucket[] = [...bucketMap.values()]
    .sort((a, b) => a.ts - b.ts)
    .map((b) => {
      let bGross = 0;
      let bNet = 0;
      let bTokens = 0;
      const byModel: TimeSeriesBucket["byModel"] = Object.create(null);
      for (const [mName, sl] of b.byModel.entries()) {
        if (FORBIDDEN_KEYS.has(mName)) continue;
        const c = computeModelCost({
          model: mName,
          input: sl.input,
          cacheRead: sl.cacheRead,
          output: sl.output,
          implicitCachePct: implicitPct,
          customRates: params.customRates,
        });
        bGross += c.grossUsd;
        bNet += c.netUsd;
        bTokens += c.totalTokens;
        byModel[mName] = {
          input: sl.input,
          cacheRead: sl.cacheRead,
          output: sl.output,
          grossUsd: c.grossUsd,
          netUsd: c.netUsd,
        };
      }
      peakRpm = Math.max(peakRpm, b.requests / alignMinutes);
      peakTpm = Math.max(peakTpm, bTokens / alignMinutes);
      return {
        ts: b.ts,
        iso: new Date(b.ts).toISOString(),
        totalGrossUsd: bGross,
        totalNetUsd: bNet,
        totalTokens: bTokens,
        totalRequests: b.requests,
        total429: b.errors429,
        ttftP50Ms: estimatePercentile(b.ttft, 0.5),
        ttftP95Ms: estimatePercentile(b.ttft, 0.95),
        e2eP50Ms: estimatePercentile(b.e2e, 0.5),
        e2eP95Ms: estimatePercentile(b.e2e, 0.95),
        byModel,
      };
    });

  // AI Studio per-project attribution & model rollup
  const asNetByProject = new Map<string, number>();
  const asModelRollup = new Map<string, { projects: Set<string>; input: number; output: number }>();
  for (const row of asModelProjMap.values()) {
    const c = computeModelCost({
      model: row.model,
      input: row.input,
      cacheRead: 0,
      output: row.output,
      implicitCachePct: implicitPct,
      customRates: params.customRates,
    });
    if (c.rate.tier === "unknown") fallbackModels.add(row.model);
    asNetByProject.set(row.project, (asNetByProject.get(row.project) ?? 0) + c.netUsd);

    let r = asModelRollup.get(row.model);
    if (!r) {
      r = { projects: new Set(), input: 0, output: 0 };
      asModelRollup.set(row.model, r);
    }
    r.projects.add(row.project);
    r.input += row.input;
    r.output += row.output;
  }

  const costByModel: AiStudioModelCostRow[] = [];
  let asInputTotal = 0;
  let asOutputTotal = 0;
  let asGrossTotal = 0;
  let asNetTotal = 0;
  let asSavedTotal = 0;

  for (const [model, acc] of asModelRollup.entries()) {
    const c = computeModelCost({
      model,
      input: acc.input,
      cacheRead: 0,
      output: acc.output,
      implicitCachePct: implicitPct,
      customRates: params.customRates,
    });
    asInputTotal += acc.input;
    asOutputTotal += acc.output;
    asGrossTotal += c.grossUsd;
    asNetTotal += c.netUsd;
    asSavedTotal += c.cacheSavedUsd;
    costByModel.push({
      model,
      projects: [...acc.projects].sort(),
      rate: c.rate,
      inputTokens: acc.input,
      outputTokens: acc.output,
      totalTokens: c.totalTokens,
      estGrossUsd: c.grossUsd,
      estNetUsd: c.netUsd,
      estCacheSavedUsd: c.cacheSavedUsd,
      isImplicitCacheEligible: c.isImplicitCacheModel,
    });
  }
  costByModel.sort((a, b) => b.estNetUsd - a.estNetUsd || b.totalTokens - a.totalTokens);

  const aiStudioTimeSeries: AiStudioTimeSeriesBucket[] = [...asBucketMap.values()]
    .sort((a, b) => a.ts - b.ts)
    .map((b) => {
      let bIn = 0;
      let bOut = 0;
      let bGross = 0;
      let bNet = 0;
      const byModel: AiStudioTimeSeriesBucket["byModel"] = Object.create(null);
      for (const [mName, sl] of b.byModel.entries()) {
        if (FORBIDDEN_KEYS.has(mName)) continue;
        const c = computeModelCost({
          model: mName,
          input: sl.input,
          cacheRead: 0,
          output: sl.output,
          implicitCachePct: implicitPct,
          customRates: params.customRates,
        });
        bIn += sl.input;
        bOut += sl.output;
        bGross += c.grossUsd;
        bNet += c.netUsd;
        byModel[mName] = { input: sl.input, output: sl.output, grossUsd: c.grossUsd, netUsd: c.netUsd };
      }
      return {
        ts: b.ts,
        iso: new Date(b.ts).toISOString(),
        requests: b.requests,
        req2xx: b.req2xx,
        req429: b.req429,
        reqOtherErr: b.reqOtherErr,
        inputTokens: bIn,
        outputTokens: bOut,
        estGrossUsd: bGross,
        estNetUsd: bNet,
        byModel,
      };
    });

  const aiStudio: AiStudioTelemetry = {
    summary: {
      totalRequests: asTotalReq,
      req2xx: as2xx,
      req429: as429,
      req5xx: as5xx,
      rate429Pct: asTotalReq > 0 ? (as429 / asTotalReq) * 100 : 0,
      totalInputTokens: asInputTotal,
      totalOutputTokens: asOutputTotal,
      totalTokens: asInputTotal + asOutputTotal,
      estGrossUsd: asGrossTotal,
      estNetUsd: asNetTotal,
      estCacheSavedUsd: asSavedTotal,
      latencyP50Ms: estimatePercentile(asLatency, 0.5),
      latencyP95Ms: estimatePercentile(asLatency, 0.95),
    },
    costByModel,
    timeSeries: aiStudioTimeSeries,
  };

  if (fallbackModels.size > 0) {
    warnings.push(
      `Fallback pricing ($1.25/$10 per 1M tok) applied to unlisted model(s): ${[...fallbackModels].join(
        ", "
      )}. Add rates to ~/.gemini-budget-monitor/models.json.`
    );
  }

  const combinedMap = new Map<string, CombinedModelRow>();
  for (const m of models) {
    combinedMap.set(m.model, {
      model: m.model,
      projects: [...m.projects],
      rate: m.rate,
      hasVertex: true,
      hasGeminiApi: false,
      totalInput: m.uncachedInput + m.cacheRead,
      totalOutput: m.output,
      totalTokens: m.totalTokens,
      vertexNetUsd: m.netUsd,
      geminiNetUsd: 0,
      grossUsd: m.grossUsd,
      netUsd: m.netUsd,
      sharePct: 0,
    });
  }
  for (const g of costByModel) {
    const existing = combinedMap.get(g.model);
    if (existing) {
      existing.hasGeminiApi = true;
      existing.projects = [...new Set([...existing.projects, ...g.projects])].sort();
      existing.totalInput += g.inputTokens;
      existing.totalOutput += g.outputTokens;
      existing.totalTokens += g.totalTokens;
      existing.geminiNetUsd += g.estNetUsd;
      existing.grossUsd += g.estGrossUsd;
      existing.netUsd += g.estNetUsd;
    } else {
      combinedMap.set(g.model, {
        model: g.model,
        projects: [...g.projects],
        rate: g.rate,
        hasVertex: false,
        hasGeminiApi: true,
        totalInput: g.inputTokens,
        totalOutput: g.outputTokens,
        totalTokens: g.totalTokens,
        vertexNetUsd: 0,
        geminiNetUsd: g.estNetUsd,
        grossUsd: g.estGrossUsd,
        netUsd: g.estNetUsd,
        sharePct: 0,
      });
    }
  }

  const combinedNetUsd = totalNetUsd + asNetTotal;
  const combinedGrossUsd = totalGrossUsd + asGrossTotal;
  const combinedModels = [...combinedMap.values()]
    .map((r) => ({ ...r, sharePct: combinedNetUsd > 0 ? (r.netUsd / combinedNetUsd) * 100 : 0 }))
    .sort((a, b) => b.netUsd - a.netUsd || b.totalTokens - a.totalTokens);

  const cloudRunServices = [...crMap.values()].sort(
    (a, b) => b.requests - a.requests || b.billableInstanceHours - a.billableInstanceHours
  );
  const cloudRunTotalRequests = cloudRunServices.reduce((a, s) => a + s.requests, 0);
  const cloudRunTotalInstanceHours = cloudRunServices.reduce((a, s) => a + s.billableInstanceHours, 0);

  const projects: ProjectSummaryRow[] = params.projects.map((proj) => {
    const pRows = modelProjectRows.filter((r) => r.project === proj);
    const pCr = cloudRunServices.filter((s) => s.project === proj);
    return {
      project: proj,
      grossUsd: pRows.reduce((a, r) => a + r.grossUsd, 0),
      netUsd: pRows.reduce((a, r) => a + r.netUsd, 0),
      cacheSavedUsd: pRows.reduce((a, r) => a + r.cacheSavedUsd, 0),
      totalTokens: pRows.reduce((a, r) => a + r.totalTokens, 0),
      requests: pRows.reduce((a, r) => a + r.requests, 0),
      errors429: pRows.reduce((a, r) => a + r.errors429, 0),
      aiStudioRequests: asReqByProject.get(proj) ?? 0,
      aiStudioNetUsd: asNetByProject.get(proj) ?? 0,
      cloudRunRequests: pCr.reduce((a, s) => a + s.requests, 0),
      cloudRunInstanceHours: pCr.reduce((a, s) => a + s.billableInstanceHours, 0),
    };
  });

  const totalTokens = totalUncachedInputTokens + totalExplicitCacheReadTokens + totalOutputTokens;
  const totalMinutes = Math.max(1, params.windowHours * 60);

  const summary: TelemetrySummary = {
    totalGrossUsd,
    totalNetUsd,
    totalCacheSavedUsd,
    projectedMonthlyGrossUsd: projectMonthlyUsd(totalGrossUsd, params.windowHours),
    projectedMonthlyNetUsd: projectMonthlyUsd(totalNetUsd, params.windowHours),
    totalUncachedInputTokens,
    totalExplicitCacheReadTokens,
    totalEstImplicitCacheTokens,
    totalOutputTokens,
    totalTokens,
    totalRequests,
    total429,
    total5xx,
    rate429Pct: totalRequests > 0 ? (total429 / totalRequests) * 100 : 0,
    ttftP50Ms: estimatePercentile(globalTtft, 0.5),
    ttftP95Ms: estimatePercentile(globalTtft, 0.95),
    e2eP50Ms: estimatePercentile(globalE2e, 0.5),
    e2eP95Ms: estimatePercentile(globalE2e, 0.95),
    avgRpm: totalRequests / totalMinutes,
    peakRpm,
    avgTpm: totalTokens / totalMinutes,
    peakTpm,
    combinedGrossUsd,
    combinedNetUsd,
    combinedCacheSavedUsd: totalCacheSavedUsd + asSavedTotal,
    combinedProjectedMonthlyGrossUsd: projectMonthlyUsd(combinedGrossUsd, params.windowHours),
    combinedProjectedMonthlyNetUsd: projectMonthlyUsd(combinedNetUsd, params.windowHours),
    combinedTotalTokens: totalTokens + aiStudio.summary.totalTokens,
    combinedTotalRequests: totalRequests + asTotalReq,
    combinedTotal429: total429 + as429,
    cloudRunTotalRequests,
    cloudRunTotalInstanceHours,
  };

  const advisor = buildCostAdvisorReport({
    windowHours: params.windowHours,
    nowMs: params.endMs,
    grantUsd: params.creditGrantUsd,
    targetRunwayDays: params.targetRunwayDays,
    implicitCachePct: implicitPct,
    customRates: params.customRates,
    summary,
    models,
    modelProjectRows,
    combinedModels,
    aiStudio,
    cloudRunServices,
    timeSeries,
  });

  return {
    meta: {
      generatedAt: new Date(params.endMs).toISOString(),
      windowHours: params.windowHours,
      startIso: new Date(params.startMs).toISOString(),
      endIso: new Date(params.endMs).toISOString(),
      alignSeconds: params.alignSeconds,
      implicitCachePct: implicitPct,
      projects: params.projects,
      warnings,
    },
    summary,
    models,
    modelProjectRows,
    combinedModels,
    projects,
    timeSeries,
    aiStudio,
    cloudRunServices,
    advisor,
  };
}

export function telemetryToCsv(data: TelemetryResponse): string {
  const header = [
    "channel",
    "project",
    "model",
    "requests",
    "errors_429",
    "rate_429_pct",
    "input_tokens",
    "output_tokens",
    "total_tokens",
    "gross_usd",
    "est_net_usd",
    "cache_saved_usd",
  ];
  const lines = [header.join(",")];
  for (const r of data.modelProjectRows) {
    lines.push(
      [
        "vertex",
        r.project,
        r.model,
        Math.round(r.requests),
        Math.round(r.errors429),
        r.rate429Pct.toFixed(2),
        Math.round(r.uncachedInput + r.cacheRead),
        Math.round(r.output),
        Math.round(r.totalTokens),
        r.grossUsd.toFixed(4),
        r.netUsd.toFixed(4),
        r.cacheSavedUsd.toFixed(4),
      ]
        .map(escapeCsvCell)
        .join(",")
    );
  }
  for (const g of data.aiStudio.costByModel) {
    lines.push(
      [
        "gemini-api",
        g.projects.join("|") || "default",
        g.model,
        0,
        0,
        "0.00",
        Math.round(g.inputTokens),
        Math.round(g.outputTokens),
        Math.round(g.totalTokens),
        g.estGrossUsd.toFixed(4),
        g.estNetUsd.toFixed(4),
        g.estCacheSavedUsd.toFixed(4),
      ]
        .map(escapeCsvCell)
        .join(",")
    );
  }
  return `${lines.join("\n")}\n`;
}

export class TelemetryService {
  private readonly cache = new Map<string, { fetchedAt: number; expiresAt: number; value: TelemetryResponse }>();
  private readonly inflight = new Map<string, Promise<TelemetryResponse>>();
  private readonly client: CloudMonitoringClient;

  constructor(client?: CloudMonitoringClient) {
    this.client = client ?? new CloudMonitoringClient();
  }

  private evictIfFull(now: number): void {
    for (const [k, v] of this.cache.entries()) {
      if (v.expiresAt <= now) this.cache.delete(k);
    }
    while (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  async getTelemetry(params: {
    projects: string[];
    hours?: number;
    startMs?: number;
    endMs?: number;
    implicitCachePct?: number;
    creditGrantUsd?: number;
    targetRunwayDays?: number;
    includeCloudRun?: boolean;
    modelsFile?: string;
    forceRefresh?: boolean;
  }): Promise<TelemetryResponse> {
    const win = resolveTimeWindow({
      hours: params.hours,
      startMs: params.startMs,
      endMs: params.endMs,
    });
    const implicitPct = Math.round(
      Math.max(0, Math.min(99, params.implicitCachePct ?? DEFAULT_IMPLICIT_CACHE_PCT))
    );
    const includeCloudRun = params.includeCloudRun !== false;
    const sortedProjects = [...params.projects].sort();

    let modelsMtime = "none";
    if (params.modelsFile && fs.existsSync(params.modelsFile)) {
      try {
        modelsMtime = `${params.modelsFile}@${Math.floor(fs.statSync(params.modelsFile).mtimeMs)}`;
      } catch {
        modelsMtime = params.modelsFile;
      }
    }

    const rangeKey = win.isCustomRange
      ? `c:${Math.floor(win.startMs / 60_000)}-${Math.floor(win.endMs / 60_000)}`
      : `h:${win.windowHours}`;
    const cacheKey = [
      sortedProjects.join(","),
      rangeKey,
      implicitPct,
      includeCloudRun ? "1" : "0",
      params.creditGrantUsd ?? "d",
      params.targetRunwayDays ?? "d",
      modelsMtime,
    ].join("|");

    const now = Date.now();
    const hit = this.cache.get(cacheKey);
    if (hit && hit.expiresAt > now) {
      if (!params.forceRefresh || now - hit.fetchedAt < FORCE_REFRESH_COOLDOWN_MS) {
        return hit.value;
      }
    }

    const existingFlight = this.inflight.get(cacheKey);
    if (existingFlight) return existingFlight;

    const flight = (async () => {
      const startIso = new Date(win.startMs).toISOString();
      const endIso = new Date(win.endMs).toISOString();
      const customRates = loadUserModelRates(params.modelsFile);

      const rawByProject = await Promise.all(
        params.projects.map((project) =>
          this.client.fetchProjectMetrics({
            project,
            startIso,
            endIso,
            alignSeconds: win.alignSeconds,
            includeCloudRun,
          })
        )
      );

      const response = aggregateTelemetry({
        rawByProject,
        projects: params.projects,
        windowHours: win.windowHours,
        startMs: win.startMs,
        endMs: win.endMs,
        alignSeconds: win.alignSeconds,
        implicitCachePct: implicitPct,
        creditGrantUsd: params.creditGrantUsd,
        targetRunwayDays: params.targetRunwayDays,
        customRates,
      });

      const doneAt = Date.now();
      this.evictIfFull(doneAt);
      this.cache.set(cacheKey, { fetchedAt: doneAt, expiresAt: doneAt + CACHE_TTL_MS, value: response });
      return response;
    })().finally(() => {
      this.inflight.delete(cacheKey);
    });

    this.inflight.set(cacheKey, flight);
    return flight;
  }
}

export { getModelRate };
