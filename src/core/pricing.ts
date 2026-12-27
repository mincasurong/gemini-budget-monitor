import * as fs from "node:fs";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface ModelRate {
  /** USD per 1,000,000 uncached input tokens */
  input: number;
  /** USD per 1,000,000 output tokens (including thinking tokens) */
  output: number;
  /** USD per 1,000,000 cached input tokens */
  cacheRead: number;
  /** Display tier label */
  tier: "frontier" | "balanced" | "fast" | "media" | "partner" | "unknown";
  /** True when Cloud Monitoring folds implicit cache hits into the raw `input` series */
  implicitCacheEligible: boolean;
}

/**
 * Built-in public GA pricing reference (USD per 1M tokens) for documented Google Cloud
 * Gemini platform & Model Garden models.
 * Users can override or extend rates locally via ~/.gemini-budget-monitor/models.json.
 */
export const PUBLIC_MODEL_RATES: Record<string, ModelRate> = {
  "gemini-2.5-pro": {
    input: 1.25,
    output: 10.0,
    cacheRead: 0.125,
    tier: "frontier",
    implicitCacheEligible: true,
  },
  "gemini-2.5-flash": {
    input: 0.3,
    output: 2.5,
    cacheRead: 0.03,
    tier: "balanced",
    implicitCacheEligible: true,
  },
  "gemini-2.5-flash-lite": {
    input: 0.1,
    output: 0.4,
    cacheRead: 0.01,
    tier: "fast",
    implicitCacheEligible: true,
  },
  "gemini-2.0-flash": {
    input: 0.15,
    output: 0.6,
    cacheRead: 0.0375,
    tier: "fast",
    implicitCacheEligible: true,
  },
  "gemini-2.5-flash-image": {
    input: 0.3,
    output: 30.0,
    cacheRead: 0.03,
    tier: "media",
    implicitCacheEligible: false,
  },
  "imagen-3.0-generate-002": {
    input: 0.3,
    output: 30.0,
    cacheRead: 0.03,
    tier: "media",
    implicitCacheEligible: false,
  },
  "imagen-3.0-fast-generate-001": {
    input: 0.2,
    output: 20.0,
    cacheRead: 0.02,
    tier: "media",
    implicitCacheEligible: false,
  },
  "claude-sonnet-4": {
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    tier: "partner",
    implicitCacheEligible: false,
  },
  "claude-3-7-sonnet@20250219": {
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    tier: "partner",
    implicitCacheEligible: false,
  },
  "claude-3-5-haiku@20241022": {
    input: 0.8,
    output: 4.0,
    cacheRead: 0.08,
    tier: "partner",
    implicitCacheEligible: false,
  },
  "llama-3.3-70b-instruct-maas": {
    input: 0.72,
    output: 0.72,
    cacheRead: 0.36,
    tier: "partner",
    implicitCacheEligible: false,
  },
};

const FALLBACK_RATE: ModelRate = {
  input: 1.25,
  output: 10.0,
  cacheRead: 0.125,
  tier: "unknown",
  implicitCacheEligible: true,
};

const PUBLIC_KEYS_BY_LENGTH = Object.keys(PUBLIC_MODEL_RATES).sort((a, b) => b.length - a.length);

function matchesModelBoundary(norm: string, key: string): boolean {
  if (norm === key) return true;
  if (!norm.startsWith(key)) return false;
  const next = norm.charAt(key.length);
  return next === "-" || next === "@" || next === ".";
}

function safeNonNegative(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function loadUserModelRates(modelsFile?: string): Record<string, ModelRate> {
  const out: Record<string, ModelRate> = Object.create(null);
  if (!modelsFile || !fs.existsSync(modelsFile)) return out;
  try {
    const raw = JSON.parse(fs.readFileSync(modelsFile, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const [modelId, entry] of Object.entries(raw)) {
      const cleanId = modelId.trim().toLowerCase();
      if (!cleanId || FORBIDDEN_KEYS.has(cleanId)) continue;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const r = entry as Record<string, unknown>;
      const input = Number(r.input);
      const output = Number(r.output);
      const cacheRead = Number(r.cacheRead ?? input * 0.1);
      if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) continue;
      out[cleanId] = {
        input,
        output,
        cacheRead: Number.isFinite(cacheRead) && cacheRead >= 0 ? cacheRead : input * 0.1,
        tier:
          r.tier === "frontier" ||
          r.tier === "balanced" ||
          r.tier === "fast" ||
          r.tier === "media" ||
          r.tier === "partner"
            ? r.tier
            : "unknown",
        implicitCacheEligible:
          typeof r.implicitCacheEligible === "boolean"
            ? r.implicitCacheEligible
            : cleanId.startsWith("gemini-") && !cleanId.includes("image"),
      };
    }
    return out;
  } catch {
    return out;
  }
}

export function getModelRate(
  model: string,
  customRates?: Record<string, ModelRate>
): ModelRate {
  const norm = model.trim().toLowerCase();
  if (!norm || FORBIDDEN_KEYS.has(norm)) {
    return { ...FALLBACK_RATE, implicitCacheEligible: false };
  }

  if (customRates && Object.hasOwn(customRates, norm)) return customRates[norm]!;
  if (Object.hasOwn(PUBLIC_MODEL_RATES, norm)) return PUBLIC_MODEL_RATES[norm]!;

  // Longest-prefix boundary matching so e.g. gemini-2.5-flash-lite-001 matches
  // gemini-2.5-flash-lite rather than gemini-2.5-flash.
  if (customRates) {
    const sortedCustom = Object.keys(customRates).sort((a, b) => b.length - a.length);
    for (const key of sortedCustom) {
      if (key && matchesModelBoundary(norm, key)) return customRates[key]!;
    }
  }
  for (const key of PUBLIC_KEYS_BY_LENGTH) {
    if (matchesModelBoundary(norm, key)) return PUBLIC_MODEL_RATES[key]!;
  }

  return {
    ...FALLBACK_RATE,
    implicitCacheEligible: norm.startsWith("gemini-") && !norm.includes("image"),
  };
}

export function isImplicitCacheEligible(
  model: string,
  explicitCacheRead: number,
  customRates?: Record<string, ModelRate>
): boolean {
  if (safeNonNegative(explicitCacheRead) > 0) return false;
  return getModelRate(model, customRates).implicitCacheEligible;
}

export interface ModelCostBreakdown {
  rate: ModelRate;
  uncachedInput: number;
  explicitCacheRead: number;
  estImplicitCacheRead: number;
  estUncachedInput: number;
  output: number;
  totalTokens: number;
  grossUsd: number;
  netUsd: number;
  cacheSavedUsd: number;
  effectiveCacheHitPct: number;
  isImplicitCacheModel: boolean;
}

export function computeModelCost(params: {
  model: string;
  input: number;
  cacheRead: number;
  output: number;
  implicitCachePct: number;
  customRates?: Record<string, ModelRate>;
}): ModelCostBreakdown {
  const rate = getModelRate(params.model, params.customRates);
  const clampedPct = Number.isFinite(params.implicitCachePct)
    ? Math.max(0, Math.min(99, params.implicitCachePct))
    : 0;
  const explicitCacheRead = safeNonNegative(params.cacheRead);
  const rawInput = safeNonNegative(params.input);
  const output = safeNonNegative(params.output);

  const uncachedInput = Math.max(0, rawInput - explicitCacheRead);
  const isImplicit = isImplicitCacheEligible(params.model, explicitCacheRead, params.customRates);
  const estImplicitCacheRead = isImplicit ? uncachedInput * (clampedPct / 100) : 0;
  const estUncachedInput = Math.max(0, uncachedInput - estImplicitCacheRead);

  const grossUsd =
    ((uncachedInput + explicitCacheRead) / 1e6) * rate.input + (output / 1e6) * rate.output;

  const netUsd =
    (estUncachedInput / 1e6) * rate.input +
    ((explicitCacheRead + estImplicitCacheRead) / 1e6) * rate.cacheRead +
    (output / 1e6) * rate.output;

  const cacheSavedUsd = Math.max(0, grossUsd - netUsd);
  const totalInput = uncachedInput + explicitCacheRead;
  const effectiveCacheHitPct =
    totalInput > 0 ? ((explicitCacheRead + estImplicitCacheRead) / totalInput) * 100 : 0;

  return {
    rate,
    uncachedInput,
    explicitCacheRead,
    estImplicitCacheRead,
    estUncachedInput,
    output,
    totalTokens: totalInput + output,
    grossUsd,
    netUsd,
    cacheSavedUsd,
    effectiveCacheHitPct,
    isImplicitCacheModel: isImplicit,
  };
}

export function projectMonthlyUsd(windowUsd: number, windowHours: number): number {
  const usd = safeNonNegative(windowUsd);
  const hours = Number.isFinite(windowHours) && windowHours >= 1 ? windowHours : 1;
  return (usd / hours) * 730;
}
