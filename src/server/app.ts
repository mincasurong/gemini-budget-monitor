import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildClearSessionCookie,
  buildSessionCookie,
  createSessionToken,
  deriveSigningSecret,
  LoginRateLimiter,
  parseCookieHeader,
  SESSION_COOKIE_NAME,
  verifyPasscode,
  verifySessionToken,
} from "../core/auth.js";
import { isLoopbackHost, type MonitorConfig } from "../core/config.js";
import { formatSafeError, validateProjectId } from "../core/dlp.js";
import {
  InvalidTimeWindowError,
  MAX_WINDOW_HOURS,
  parseStrictCalendarDate,
  TelemetryService,
  telemetryToCsv,
} from "../core/telemetry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.resolve(__dirname, "../../public");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export interface ServerOptions {
  config: MonitorConfig;
  telemetryService?: TelemetryService;
  publicDir?: string;
}

export interface RunningMonitorServer {
  server: http.Server;
  host: string;
  port: number;
  baseUrl: string;
  authRequired: boolean;
  close(): Promise<void>;
}

function setSecurityHeaders(res: http.ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "form-action 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
    ].join("; ")
  );
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 32_768): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finishResolve = (val: unknown) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        finishReject(new Error("Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      if (chunks.length === 0) {
        finishResolve({});
        return;
      }
      try {
        finishResolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        finishReject(new Error("Invalid JSON body."));
      }
    });
    req.on("error", (err) => finishReject(err instanceof Error ? err : new Error(String(err))));
  });
}

function extractHostWithoutPort(rawHost: string): string {
  const h = rawHost.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end > 0 ? h.slice(0, end + 1) : "";
  }
  return h.split(":")[0] || "";
}

function isSameOriginPost(req: http.IncomingMessage): boolean {
  const fetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }
  const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (origin) {
    const reqHost = String(req.headers.host || "").trim().toLowerCase();
    try {
      const originUrl = new URL(origin);
      if (!reqHost || originUrl.host.toLowerCase() !== reqHost) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function extractClientIp(req: http.IncomingMessage): string {
  if (process.env.K_SERVICE && typeof req.headers["x-forwarded-for"] === "string") {
    const parts = req.headers["x-forwarded-for"]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      // Behind Google Front End / Cloud Run, the rightmost IP is proxy-appended
      return parts[parts.length - 1]!;
    }
  }
  return req.socket.remoteAddress || "local";
}

export function createMonitorRequestHandler(options: ServerOptions): http.RequestListener {
  const { config } = options;
  const publicDir = path.resolve(options.publicDir ?? DEFAULT_PUBLIC_DIR);
  const telemetryService = options.telemetryService ?? new TelemetryService();
  const authRequired = Boolean(config.passcode);
  const signingSecret = deriveSigningSecret(config.passcode, config.sessionSecret);
  const rateLimiter = new LoginRateLimiter(12, 15 * 60_000, 4096);
  const loopbackOnly = isLoopbackHost(config.host);

  const isRequestSecure = (req: http.IncomingMessage): boolean => {
    const proto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
    return proto === "https";
  };

  const isAuthenticated = (req: http.IncomingMessage): boolean => {
    if (!authRequired) return true;
    const cookies = parseCookieHeader(req.headers.cookie);
    if (verifySessionToken(cookies[SESSION_COOKIE_NAME], signingSecret)) return true;
    const authHeader = String(req.headers.authorization || "");
    if (authHeader.startsWith("Bearer ")) {
      return verifySessionToken(authHeader.slice(7).trim(), signingSecret);
    }
    return false;
  };

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    setSecurityHeaders(res);
    const method = (req.method || "GET").toUpperCase();

    // DNS rebinding defense on loopback servers
    if (loopbackOnly && req.headers.host) {
      const hostOnly = extractHostWithoutPort(String(req.headers.host));
      if (hostOnly !== "127.0.0.1" && hostOnly !== "localhost" && hostOnly !== "[::1]") {
        sendJson(res, 403, {
          error: "forbidden_host",
          message: "Blocked non-loopback Host header.",
        });
        return;
      }
    }

    let url: URL;
    try {
      url = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { error: "bad_request", message: "Malformed request URL." });
      return;
    }
    const pathname = url.pathname;

    // 1. Public health endpoints
    if (method === "GET" && (pathname === "/health" || pathname === "/api/health")) {
      sendJson(res, 200, { status: "ok", service: "gemini-budget-monitor" });
      return;
    }

    // 2. Auth status & passcode login/logout
    if (method === "GET" && pathname === "/api/auth/status") {
      sendJson(res, 200, {
        authRequired,
        authenticated: isAuthenticated(req),
        configuredProjects: config.projects.length,
        defaults: {
          implicitCachePct: config.implicitCachePct,
          creditGrantUsd: config.creditGrantUsd,
          targetRunwayDays: config.targetRunwayDays,
        },
      });
      return;
    }

    if (method === "POST" && (pathname === "/api/auth/login" || pathname === "/api/auth/logout")) {
      if (!isSameOriginPost(req)) {
        sendJson(res, 403, { error: "csrf_rejected", message: "Cross-origin POST rejected." });
        return;
      }

      if (pathname === "/api/auth/logout") {
        res.setHeader("Set-Cookie", buildClearSessionCookie(isRequestSecure(req)));
        sendJson(res, 200, { ok: true });
        return;
      }

      if (!authRequired || !config.passcode) {
        sendJson(res, 200, { ok: true, authRequired: false });
        return;
      }

      const contentType = String(req.headers["content-type"] || "").toLowerCase();
      if (!contentType.startsWith("application/json")) {
        sendJson(res, 415, { error: "unsupported_media_type", message: "Expected application/json." });
        return;
      }

      const clientKey = extractClientIp(req);
      if (rateLimiter.isBlocked(clientKey)) {
        sendJson(res, 429, {
          error: "rate_limited",
          message: "Too many failed attempts. Try again later.",
        });
        return;
      }
      try {
        const body = (await readJsonBody(req)) as { passcode?: unknown };
        const candidate = typeof body.passcode === "string" ? body.passcode : "";
        if (!verifyPasscode(candidate, config.passcode)) {
          rateLimiter.recordFailure(clientKey);
          sendJson(res, 401, { error: "invalid_passcode", message: "Incorrect passcode." });
          return;
        }
        rateLimiter.reset(clientKey);
        const token = createSessionToken(signingSecret);
        res.setHeader("Set-Cookie", buildSessionCookie(token, isRequestSecure(req)));
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, 400, { error: "bad_request", message: formatSafeError(err) });
      }
      return;
    }

    // 3. Protected API routes
    if (pathname.startsWith("/api/")) {
      if (!isAuthenticated(req)) {
        sendJson(res, 401, { error: "unauthorized", message: "Authentication required." });
        return;
      }

      if (
        method === "GET" &&
        (pathname === "/api/telemetry" || pathname === "/api/export.csv" || pathname === "/api/export.json")
      ) {
        if (config.projects.length === 0) {
          sendJson(res, 400, {
            error: "no_projects_configured",
            message:
              "No Google Cloud projects configured. Set GCP_BUDGET_PROJECTS or pass --projects project-a,project-b.",
          });
          return;
        }

        try {
          const requestedProj = url.searchParams.get("project")?.trim();
          let targetProjects = config.projects;
          if (requestedProj && requestedProj !== "all") {
            const safeProj = validateProjectId(requestedProj);
            if (!config.projects.includes(safeProj)) {
              sendJson(res, 400, {
                error: "unknown_project",
                message: `Project "${safeProj}" is not in the configured allowlist.`,
              });
              return;
            }
            targetProjects = [safeProj];
          }

          const hoursRaw = url.searchParams.get("hours");
          const hours = hoursRaw !== null ? Number(hoursRaw) : 24;
          if (!Number.isFinite(hours) || hours < 1 || hours > MAX_WINDOW_HOURS) {
            sendJson(res, 400, {
              error: "invalid_time_window",
              message: `Parameter 'hours' must be between 1 and ${MAX_WINDOW_HOURS}.`,
            });
            return;
          }

          const startMs = parseStrictCalendarDate(url.searchParams.get("start"), false);
          const endMs = parseStrictCalendarDate(url.searchParams.get("end"), true);
          const pctParam = url.searchParams.get("implicitCachePct");
          const implicitCachePct =
            pctParam !== null && Number.isFinite(Number(pctParam))
              ? Math.round(Math.max(0, Math.min(99, Number(pctParam))))
              : config.implicitCachePct;
          const forceRefresh = url.searchParams.get("refresh") === "1";

          const data = await telemetryService.getTelemetry({
            projects: targetProjects,
            hours,
            startMs,
            endMs,
            implicitCachePct,
            creditGrantUsd: config.creditGrantUsd,
            targetRunwayDays: config.targetRunwayDays,
            modelsFile: config.modelsFile,
            forceRefresh,
          });

          if (pathname === "/api/export.csv") {
            res.statusCode = 200;
            res.setHeader("Content-Type", "text/csv; charset=utf-8");
            res.setHeader("Content-Disposition", 'attachment; filename="gemini-budget-telemetry.csv"');
            res.setHeader("Cache-Control", "no-store");
            res.end(telemetryToCsv(data));
            return;
          }

          if (pathname === "/api/export.json") {
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.setHeader("Content-Disposition", 'attachment; filename="gemini-budget-telemetry.json"');
            res.setHeader("Cache-Control", "no-store");
            res.end(JSON.stringify(data, null, 2));
            return;
          }

          sendJson(res, 200, data);
        } catch (err) {
          if (err instanceof InvalidTimeWindowError) {
            sendJson(res, 400, { error: err.code, message: err.message });
            return;
          }
          sendJson(res, 500, { error: "telemetry_error", message: formatSafeError(err) });
        }
        return;
      }

      sendJson(res, 404, { error: "not_found" });
      return;
    }

    // 4. Static web dashboard files (cross-platform path-traversal safe)
    if (method !== "GET" && method !== "HEAD") {
      res.statusCode = 405;
      res.end("Method Not Allowed");
      return;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      res.statusCode = 400;
      res.end("Bad Request");
      return;
    }

    const relReq = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
    const resolved = path.resolve(publicDir, relReq);
    const relative = path.relative(publicDir, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }

    const hasFile = fs.existsSync(resolved) && fs.statSync(resolved).isFile();
    if (!hasFile && path.extname(relReq) !== "") {
      res.statusCode = 404;
      res.end("Not Found");
      return;
    }

    const targetFile = hasFile ? resolved : path.join(publicDir, "index.html");
    if (!fs.existsSync(targetFile)) {
      res.statusCode = 404;
      res.end("Dashboard assets not found.");
      return;
    }

    const ext = path.extname(targetFile).toLowerCase();
    res.statusCode = 200;
    res.setHeader("Content-Type", MIME_TYPES[ext] || "application/octet-stream");
    res.setHeader("Cache-Control", ext === ".html" ? "no-cache" : "public, max-age=300");
    if (method === "HEAD") {
      res.end();
      return;
    }
    res.end(fs.readFileSync(targetFile));
  };

  // Top-level async guard guarantees zero unhandled rejections can ever crash the process
  return (req, res) => {
    void handleRequest(req, res).catch((err) => {
      sendJson(res, 500, { error: "internal_error", message: formatSafeError(err) });
    });
  };
}

export async function startMonitorServer(options: ServerOptions): Promise<RunningMonitorServer> {
  const { config } = options;

  if (!isLoopbackHost(config.host) && !config.passcode) {
    throw new Error(
      `Refusing to bind non-loopback host "${config.host}" without BUDGET_DASHBOARD_PASSCODE. Set BUDGET_DASHBOARD_PASSCODE or bind to 127.0.0.1.`
    );
  }

  const handler = createMonitorRequestHandler(options);
  const server = http.createServer(handler);
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const displayHost = addr.address === "0.0.0.0" || addr.address === "::" ? "127.0.0.1" : addr.address;

  return {
    server,
    host: addr.address,
    port: addr.port,
    baseUrl: `http://${displayHost}:${addr.port}`,
    authRequired: Boolean(config.passcode),
    close: () =>
      new Promise<void>((resolve, reject) => {
        const forceTimer = setTimeout(() => {
          server.closeAllConnections?.();
        }, 3_000);
        forceTimer.unref();
        server.closeIdleConnections?.();
        server.close((err) => {
          clearTimeout(forceTimer);
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}
