import { GoogleAuth } from "google-auth-library";
import { formatSafeError, validateProjectId } from "./dlp.js";

export interface MonitoringDistribution {
  count?: string | number;
  mean?: number;
  bucketOptions?: {
    exponentialBuckets?: {
      numFiniteBuckets?: number;
      growthFactor?: number;
      scale?: number;
    };
    linearBuckets?: {
      numFiniteBuckets?: number;
      width?: number;
      offset?: number;
    };
    explicitBuckets?: {
      bounds?: number[];
    };
  };
  bucketCounts?: Array<string | number>;
}

export interface MonitoringPoint {
  interval?: { startTime?: string; endTime?: string };
  value?: {
    int64Value?: string | number;
    doubleValue?: number;
    distributionValue?: MonitoringDistribution;
  };
}

export interface MonitoringTimeSeries {
  metric?: { type?: string; labels?: Record<string, string> };
  resource?: { type?: string; labels?: Record<string, string> };
  points?: MonitoringPoint[];
}

export interface ProjectRawMetrics {
  project: string;
  tokenSeries: MonitoringTimeSeries[];
  invocationSeries: MonitoringTimeSeries[];
  ttftSeries: MonitoringTimeSeries[];
  e2eSeries: MonitoringTimeSeries[];
  aiStudioRequestSeries: MonitoringTimeSeries[];
  aiStudioLatencySeries: MonitoringTimeSeries[];
  aiStudioOutputTokenSeries: MonitoringTimeSeries[];
  aiStudioInputTokenSeries: MonitoringTimeSeries[];
  cloudRunRequestSeries: MonitoringTimeSeries[];
  cloudRunInstanceSeries: MonitoringTimeSeries[];
  errors: string[];
}

export interface MonitoringClientOptions {
  fetchImpl?: typeof fetch;
  getToken?: () => Promise<string>;
  maxPages?: number;
  maxRetries?: number;
}

export const AI_STUDIO_INPUT_QUOTA_METRICS = [
  "generativelanguage.googleapis.com/quota/generate_content_paid_tier_input_token_count/usage",
  "generativelanguage.googleapis.com/quota/generate_content_paid_tier_2_input_token_count/usage",
  "generativelanguage.googleapis.com/quota/generate_content_paid_tier_3_input_token_count/usage",
  "generativelanguage.googleapis.com/quota/generate_content_free_tier_input_token_count/usage",
] as const;

export function selectAlignmentPeriodSeconds(hours: number): number {
  if (hours <= 6) return 300;
  if (hours <= 48) return 3600;
  if (hours <= 240) return 21_600;
  return 86_400;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class CloudMonitoringClient {
  private auth: GoogleAuth | null = null;
  private cachedToken: { token: string; expiresAt: number } | null = null;
  private inflightToken: Promise<string> | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly customGetToken?: () => Promise<string>;
  private readonly maxPages: number;
  private readonly maxRetries: number;

  constructor(options: MonitoringClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.customGetToken = options.getToken;
    this.maxPages = Math.max(1, options.maxPages ?? 10);
    this.maxRetries = Math.max(0, options.maxRetries ?? 2);
  }

  private async getAccessToken(): Promise<string> {
    if (this.customGetToken) return this.customGetToken();
    const now = Date.now();
    if (this.cachedToken && this.cachedToken.expiresAt > now) {
      return this.cachedToken.token;
    }
    if (!this.inflightToken) {
      this.inflightToken = (async () => {
        if (!this.auth) {
          this.auth = new GoogleAuth({
            scopes: ["https://www.googleapis.com/auth/monitoring.read"],
          });
        }
        const client = await this.auth.getClient();
        const res = await client.getAccessToken();
        const token = typeof res === "string" ? res : res?.token;
        if (!token) {
          throw new Error(
            "Failed to acquire Google Cloud ADC token. Run `gcloud auth application-default login`."
          );
        }
        this.cachedToken = { token, expiresAt: Date.now() + 5 * 60_000 };
        return token;
      })().finally(() => {
        this.inflightToken = null;
      });
    }
    return this.inflightToken;
  }

  private async fetchWithRetry(url: string, token: string): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const resp = await this.fetchImpl(url, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(25_000),
        });
        if (resp.status !== 429 && resp.status < 500) {
          return resp;
        }
        if (attempt === this.maxRetries) return resp;
      } catch (err) {
        lastError = err;
        if (attempt === this.maxRetries) throw err;
      }
      const backoffMs = Math.min(4000, 250 * Math.pow(2, attempt) + Math.floor(Math.random() * 150));
      await sleep(backoffMs);
    }
    throw lastError instanceof Error ? lastError : new Error("Cloud Monitoring request failed.");
  }

  async queryTimeSeries(params: {
    project: string;
    filter: string;
    startIso: string;
    endIso: string;
    alignSeconds: number;
    aligner?: "ALIGN_SUM" | "ALIGN_DELTA";
    onWarning?: (msg: string) => void;
  }): Promise<MonitoringTimeSeries[]> {
    const safeProject = validateProjectId(params.project);
    const token = await this.getAccessToken();
    const out: MonitoringTimeSeries[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < this.maxPages; page += 1) {
      const url = new URL(
        `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(safeProject)}/timeSeries`
      );
      if (url.hostname !== "monitoring.googleapis.com") {
        throw new Error("Blocked non-Google Cloud Monitoring host.");
      }
      url.searchParams.set("filter", params.filter);
      url.searchParams.set("interval.startTime", params.startIso);
      url.searchParams.set("interval.endTime", params.endIso);
      url.searchParams.set("aggregation.alignmentPeriod", `${params.alignSeconds}s`);
      url.searchParams.set("aggregation.perSeriesAligner", params.aligner ?? "ALIGN_SUM");
      url.searchParams.set("pageSize", "1000");
      if (pageToken) url.searchParams.set("pageToken", pageToken);

      const resp = await this.fetchWithRetry(url.toString(), token);

      if (!resp.ok) {
        const body = await resp.text().catch(() => "");
        if (resp.status === 404 || (resp.status === 400 && body.includes("Cannot find metric"))) {
          return out;
        }
        throw new Error(`Cloud Monitoring HTTP ${resp.status}: ${body.slice(0, 200)}`);
      }

      const data = (await resp.json()) as {
        timeSeries?: MonitoringTimeSeries[];
        nextPageToken?: string;
      };
      if (Array.isArray(data.timeSeries)) {
        out.push(...data.timeSeries);
      }
      if (!data.nextPageToken) {
        pageToken = undefined;
        break;
      }
      pageToken = data.nextPageToken;
    }

    if (pageToken) {
      params.onWarning?.(
        `${safeProject}: Cloud Monitoring pagination truncated after ${this.maxPages} pages (${out.length} series).`
      );
    }

    return out;
  }

  async fetchProjectMetrics(params: {
    project: string;
    startIso: string;
    endIso: string;
    alignSeconds: number;
    includeCloudRun: boolean;
  }): Promise<ProjectRawMetrics> {
    const safeProject = validateProjectId(params.project);
    const errors: string[] = [];

    const safeQuery = async (
      label: string,
      filter: string,
      aligner: "ALIGN_SUM" | "ALIGN_DELTA" = "ALIGN_SUM"
    ): Promise<MonitoringTimeSeries[]> => {
      try {
        return await this.queryTimeSeries({
          project: safeProject,
          filter,
          startIso: params.startIso,
          endIso: params.endIso,
          alignSeconds: params.alignSeconds,
          aligner,
          onWarning: (msg) => errors.push(msg),
        });
      } catch (err) {
        errors.push(`${safeProject}/${label}: ${formatSafeError(err)}`);
        return [];
      }
    };

    const [
      tokenSeries,
      invocationSeries,
      ttftSeries,
      e2eSeries,
      aiStudioRequestSeries,
      aiStudioLatencySeries,
      aiStudioOutputTokenSeries,
      aiStudioInputBuckets,
      cloudRunRequestSeries,
      cloudRunInstanceSeries,
    ] = await Promise.all([
      safeQuery(
        "vertex.token_count",
        'metric.type="aiplatform.googleapis.com/publisher/online_serving/token_count"'
      ),
      safeQuery(
        "vertex.model_invocation_count",
        'metric.type="aiplatform.googleapis.com/publisher/online_serving/model_invocation_count"'
      ),
      safeQuery(
        "vertex.first_token_latencies",
        'metric.type="aiplatform.googleapis.com/publisher/online_serving/first_token_latencies"',
        "ALIGN_DELTA"
      ),
      safeQuery(
        "vertex.model_invocation_latencies",
        'metric.type="aiplatform.googleapis.com/publisher/online_serving/model_invocation_latencies" AND metric.labels.latency_type="total"',
        "ALIGN_DELTA"
      ),
      safeQuery(
        "gemini_api.request_count",
        'metric.type="serviceruntime.googleapis.com/api/request_count" AND resource.labels.service="generativelanguage.googleapis.com"'
      ),
      safeQuery(
        "gemini_api.request_latencies",
        'metric.type="serviceruntime.googleapis.com/api/request_latencies" AND resource.labels.service="generativelanguage.googleapis.com"',
        "ALIGN_DELTA"
      ),
      safeQuery(
        "gemini_api.output_tokens",
        'metric.type="generativelanguage.googleapis.com/generate_content_usage_output_token_count"'
      ),
      Promise.all(
        AI_STUDIO_INPUT_QUOTA_METRICS.map((mType) =>
          safeQuery("gemini_api.input_tokens", `metric.type="${mType}"`)
        )
      ),
      params.includeCloudRun
        ? safeQuery("cloudrun.request_count", 'metric.type="run.googleapis.com/request_count"')
        : Promise.resolve([]),
      params.includeCloudRun
        ? safeQuery(
            "cloudrun.billable_instance_time",
            'metric.type="run.googleapis.com/container/billable_instance_time"'
          )
        : Promise.resolve([]),
    ]);

    return {
      project: safeProject,
      tokenSeries,
      invocationSeries,
      ttftSeries,
      e2eSeries,
      aiStudioRequestSeries,
      aiStudioLatencySeries,
      aiStudioOutputTokenSeries,
      aiStudioInputTokenSeries: aiStudioInputBuckets.flat(),
      cloudRunRequestSeries,
      cloudRunInstanceSeries,
      errors,
    };
  }
}
