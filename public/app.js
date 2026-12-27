(() => {
  const $ = (id) => document.getElementById(id);

  function safeReadStorage(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v !== null ? v : fallback;
    } catch {
      return fallback;
    }
  }

  function safeWriteStorage(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Ignore storage quota or sandbox restrictions
    }
  }

  const state = {
    hours: 24,
    customStart: "",
    customEnd: "",
    project: "all",
    implicitCachePct: 90,
    activePage: "summary",
    theme: safeReadStorage("gbm_theme", "light") === "dark" ? "dark" : "light",
    privacyBlur: safeReadStorage("gbm_privacy", "blur") !== "off",
    authRequired: false,
    authenticated: false,
    knownProjects: [],
    data: null,
  };

  let activeFetchController = null;

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtUsd(v, digits = 2) {
    const n = Number(v);
    const safe = Number.isFinite(n) ? n : 0;
    return `$${safe.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  }

  function fmtTok(v) {
    const n = Number(v);
    const safe = Number.isFinite(n) && n > 0 ? n : 0;
    if (safe >= 1e9) return `${(safe / 1e9).toFixed(2)}B`;
    if (safe >= 1e6) return `${(safe / 1e6).toFixed(2)}M`;
    if (safe >= 1e3) return `${(safe / 1e3).toFixed(1)}K`;
    return String(Math.round(safe));
  }

  function fmtInt(v) {
    const n = Number(v);
    return Math.round(Number.isFinite(n) ? n : 0).toLocaleString();
  }

  function applyThemeAndPrivacy() {
    document.documentElement.setAttribute("data-theme", state.theme);
    document.documentElement.setAttribute("data-privacy", state.privacyBlur ? "blur" : "clear");
    const themeBtn = $("theme-toggle");
    themeBtn.textContent = state.theme === "dark" ? "Light" : "Dark";
    themeBtn.setAttribute("aria-pressed", String(state.theme === "dark"));

    const pt = $("privacy-toggle");
    pt.textContent = state.privacyBlur ? "Blur ON" : "Blur OFF";
    pt.classList.toggle("active-pill", state.privacyBlur);
    pt.setAttribute("aria-pressed", String(state.privacyBlur));
  }

  function syncCacheControls(pct) {
    $("cache-slider").value = String(pct);
    $("mob-cache-slider").value = String(pct);
    $("cache-readout").textContent = `${pct}%`;
    $("mob-cache-readout").textContent = `${pct}%`;
    document.querySelectorAll("#cache-presets button, #mob-cache-presets button").forEach((b) => {
      const active = Number(b.getAttribute("data-pct")) === pct;
      b.classList.toggle("active", active);
      b.setAttribute("aria-pressed", String(active));
    });
  }

  function setActivePage(page) {
    state.activePage = page;
    for (const id of ["summary", "vertex", "gemini", "cloudrun"]) {
      $(`page-${id}`).classList.toggle("hidden", id !== page);
    }
    document.querySelectorAll("#sidebar-nav .nav-item, #mobile-dock .dock-btn").forEach((b) => {
      const active = b.getAttribute("data-page") === page;
      b.classList.toggle("active", active);
      if (active) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    });
    if (page === "summary" && state.data) renderSummaryChart(state.data);
  }

  function renderProjectPills() {
    const el = $("project-pills");
    const count = state.knownProjects.length;
    const pills = [
      `<button type="button" class="proj-pill ${state.project === "all" ? "active" : ""}" data-project="all" aria-pressed="${state.project === "all"}">All Projects${count ? ` (${count})` : ""}</button>`,
      ...state.knownProjects.map(
        (p) =>
          `<button type="button" class="proj-pill ${state.project === p ? "active" : ""}" data-project="${esc(
            p
          )}" aria-pressed="${state.project === p}"><span class="sensitive-id">${esc(p)}</span></button>`
      ),
    ];
    el.innerHTML = pills.join("");
  }

  function renderSummaryChart(d) {
    const svg = $("summary-chart");
    const vSeries = d?.timeSeries || [];
    const gByTs = new Map((d?.aiStudio?.timeSeries || []).map((b) => [b.ts, b]));
    const W = Math.max(300, Math.round(svg.clientWidth || 760));
    const H = 210;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);

    if (vSeries.length === 0) {
      svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="currentColor" fill-opacity="0.55" font-size="12" font-family="monospace">No time-series buckets in selected window</text>`;
      return;
    }

    const vals = vSeries.map((b) => {
      const v = Number(b.totalNetUsd);
      const g = Number(gByTs.get(b.ts)?.estNetUsd);
      const sum = (Number.isFinite(v) && v > 0 ? v : 0) + (Number.isFinite(g) && g > 0 ? g : 0);
      return sum;
    });
    const maxV = Math.max(0.01, ...vals);
    const padL = 56;
    const padR = 16;
    const padT = 16;
    const padB = 28;
    const plotW = Math.max(40, W - padL - padR);
    const plotH = H - padT - padB;
    const xAt = (i) => (vals.length === 1 ? padL + plotW / 2 : padL + (i / (vals.length - 1)) * plotW);
    const yAt = (v) => padT + plotH * (1 - Math.max(0, v) / maxV);

    const grid = [0, 0.5, 1]
      .map((f) => {
        const y = (padT + plotH * (1 - f)).toFixed(1);
        const label = fmtUsd(maxV * f, maxV < 10 ? 2 : 0);
        return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="currentColor" stroke-opacity="0.14" />
                <text x="${padL - 8}" y="${Number(y) + 4}" text-anchor="end" fill="currentColor" fill-opacity="0.65" font-size="11" font-family="monospace">${esc(label)}</text>`;
      })
      .join("");

    const labelIndices =
      vSeries.length === 1 ? [0] : [0, Math.floor((vSeries.length - 1) / 2), vSeries.length - 1];
    const xLabels = [...new Set(labelIndices)]
      .map((idx) => {
        const iso = vSeries[idx]?.iso || "";
        const txt = iso ? iso.slice(5, 16).replace("T", " ") : "";
        const anchor = idx === 0 ? "start" : idx === vSeries.length - 1 ? "end" : "middle";
        return `<text x="${xAt(idx).toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" fill="currentColor" fill-opacity="0.6" font-size="10" font-family="monospace">${esc(txt)}</text>`;
      })
      .join("");

    let bodySvg = "";
    if (vals.length === 1) {
      const cx = xAt(0).toFixed(1);
      const cy = yAt(vals[0]).toFixed(1);
      const barH = Math.max(2, padT + plotH - yAt(vals[0])).toFixed(1);
      bodySvg = `
        <rect x="${(Number(cx) - 18).toFixed(1)}" y="${cy}" width="36" height="${barH}" rx="6" fill="var(--accent)" fill-opacity="0.28" />
        <circle cx="${cx}" cy="${cy}" r="5" fill="var(--accent)" />
      `;
    } else {
      const pts = vals.map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`);
      const area = `M ${xAt(0).toFixed(1)},${(padT + plotH).toFixed(1)} L ${pts.join(" L ")} L ${xAt(
        vals.length - 1
      ).toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
      bodySvg = `
        <path d="${area}" fill="url(#gbmGrad)" />
        <polyline fill="none" stroke="var(--accent)" stroke-width="2.5" points="${pts.join(" ")}" />
      `;
    }

    svg.innerHTML = `
      <defs>
        <linearGradient id="gbmGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.32" />
          <stop offset="100%" stop-color="var(--accent)" stop-opacity="0.02" />
        </linearGradient>
      </defs>
      ${grid}
      ${bodySvg}
      ${xLabels}
    `;
  }

  function renderDashboard(d) {
    const s = d.summary;
    const rw = d.advisor.creditRunway;

    $("window-range").textContent = `${d.meta.startIso.slice(5, 16).replace("T", " ")} -> ${d.meta.endIso
      .slice(5, 16)
      .replace("T", " ")} UTC`;

    const warnEl = $("warn-banner");
    if (d.meta.warnings && d.meta.warnings.length > 0) {
      warnEl.classList.remove("hidden");
      warnEl.textContent = `Monitoring warnings: ${d.meta.warnings.slice(0, 2).join(" | ")}`;
    } else {
      warnEl.classList.add("hidden");
    }

    $("nav-badge-summary").textContent = fmtUsd(s.combinedNetUsd, 0);
    $("nav-badge-vertex").textContent = fmtUsd(s.totalNetUsd, 0);
    $("nav-badge-gemini").textContent = fmtUsd(d.aiStudio.summary.estNetUsd, 0);
    $("nav-badge-cloudrun").textContent = String(d.cloudRunServices.length);

    $("sum-net").textContent = fmtUsd(s.combinedNetUsd);
    $("sum-net-sub").textContent = `Vertex ${fmtUsd(s.totalNetUsd)} + Gemini ${fmtUsd(d.aiStudio.summary.estNetUsd)}`;
    $("sum-gross").textContent = fmtUsd(s.combinedGrossUsd);
    $("sum-saved-sub").textContent = `Cache saved ${fmtUsd(s.combinedCacheSavedUsd)}`;
    $("sum-tokens").textContent = fmtTok(s.combinedTotalTokens);
    $("sum-tokens-sub").textContent = `Vertex ${fmtTok(s.totalTokens)} · Gemini ${fmtTok(d.aiStudio.summary.totalTokens)}`;
    $("sum-reqs").textContent = fmtInt(s.combinedTotalRequests);
    $("sum-429-sub").textContent = `${fmtInt(s.combinedTotal429)} HTTP 429 (${s.rate429Pct.toFixed(1)}% Vertex)`;
    $("sum-proj-mo").textContent = `Projected: ${fmtUsd(s.combinedProjectedMonthlyNetUsd, 0)}/mo net`;

    renderSummaryChart(d);

    const pace = $("runway-pace-badge");
    pace.className = `badge ${
      rw.paceStatus === "sustainable" ? "badge-ok" : rw.paceStatus === "elevated" ? "badge-warn" : "badge-danger"
    }`;
    pace.textContent =
      rw.paceStatus === "sustainable" ? "Sustainable" : rw.paceStatus === "elevated" ? "Elevated" : "Exceeds Target";
    $("rw-daily").textContent = `${fmtUsd(rw.dailyNetBurnUsd)}/d`;
    $("rw-target").textContent = `Target ${fmtUsd(rw.dailyTargetBurnUsd)}/d ($${fmtInt(rw.defaultGrantUsd)} grant)`;
    $("rw-days").textContent = rw.runwayDaysNetOnGrant ? `${Math.round(rw.runwayDaysNetOnGrant)}d` : "—";
    $("rw-exhaust").textContent = `0% cache floor: ${rw.runwayDaysGrossOnGrant ? `${Math.round(rw.runwayDaysGrossOnGrant)}d` : "—"}`;
    $("rw-savings").textContent = `${fmtUsd(d.advisor.totalPotentialMonthlySavingsUsd, 0)}/mo`;
    $("rw-opt-burn").textContent = `Optimized: ${fmtUsd(d.advisor.optimizedMonthlyNetBurnUsd, 0)}/mo`;
    $("rw-latency").textContent = `${s.ttftP95Ms ? `${Math.round(s.ttftP95Ms)}ms` : "—"} / ${
      s.e2eP95Ms ? `${(s.e2eP95Ms / 1000).toFixed(1)}s` : "—"
    }`;
    $("rw-rpm").textContent = `Peak ${s.peakRpm.toFixed(1)} RPM · Avg ${s.avgRpm.toFixed(1)} RPM`;

    $("runway-scenarios").innerHTML = rw.cacheScenarios
      .map(
        (sc) => `
        <button type="button" class="scenario-pill ${sc.cacheHitPct === state.implicitCachePct ? "active" : ""}" data-sim="${sc.cacheHitPct}" aria-pressed="${sc.cacheHitPct === state.implicitCachePct}">
          <span class="mono-xs muted">${sc.cacheHitPct}% Cache</span>
          <strong class="mono-xs">${fmtUsd(sc.monthlyBurnUsd, 0)}/mo</strong>
          <span class="mono-dim">${sc.runwayDaysOnGrant ? `${Math.round(sc.runwayDaysOnGrant)}d runway` : "—"}</span>
        </button>`
      )
      .join("");

    $("advisor-list").innerHTML =
      d.advisor.recommendations.length === 0
        ? `<div class="mono-dim">No active cost optimization alerts in this window.</div>`
        : d.advisor.recommendations
            .map((r) => {
              const prioCls =
                r.priority === "high" ? "badge-danger" : r.priority === "medium" ? "badge-warn" : "badge-info";
              return `
            <div class="advisor-item">
              <div>
                <div class="badge-row mb-4">
                  <span class="badge ${prioCls}">${esc(r.priority)}</span>
                  <span class="mono-dim">${esc(r.target)}</span>
                </div>
                <strong class="item-title">${esc(r.title)}</strong>
                <div class="mono-xs muted mt-2">${esc(r.detail)}</div>
                <div class="mono-xs text-accent mt-3">-&gt; ${esc(r.action)}</div>
              </div>
              <span class="badge badge-ok mono-xs">-${fmtUsd(r.estMonthlySavingsUsd, 0)}/mo</span>
            </div>`;
            })
            .join("");

    const alerts = d.advisor.anomalyAlerts || [];
    const hasCritical = alerts.some((a) => a.severity === "critical");
    const ab = $("anomaly-badge");
    ab.className = `badge ${alerts.length === 0 ? "badge-ok" : hasCritical ? "badge-danger" : "badge-warn"}`;
    ab.textContent = `${alerts.length} Anomaly Alert${alerts.length === 1 ? "" : "s"}`;
    $("anomaly-strip").innerHTML = alerts
      .map(
        (a) => `
        <div class="anomaly-item ${a.severity === "critical" ? "critical" : ""}">
          <div>
            <strong class="item-title">${esc(a.title)}</strong>
            <div class="mono-xs muted mt-2">${esc(a.detail)}</div>
          </div>
          <span class="badge ${a.severity === "critical" ? "badge-danger" : "badge-warn"} mono-xs">${esc(a.metricValue)}</span>
        </div>`
      )
      .join("");

    const eff = d.advisor.efficiencyLeaderboard || [];
    $("eff-tbody").innerHTML =
      eff.length === 0
        ? `<tr><td colspan="7" class="muted">No model telemetry in selected window.</td></tr>`
        : eff
            .slice(0, 15)
            .map(
              (r) => `
            <tr>
              <td><strong class="mono-xs">${esc(r.model)}</strong></td>
              <td><span class="mono-xs sensitive-id">${esc(r.project)}</span></td>
              <td class="num"><span class="badge ${r.efficiencyScore >= 85 ? "badge-ok" : r.efficiencyScore >= 65 ? "badge-warn" : "badge-danger"}">${r.efficiencyScore}</span></td>
              <td class="num">${r.rate429Pct > 5 ? `<span class="badge badge-danger">${r.rate429Pct.toFixed(1)}%</span>` : `${r.rate429Pct.toFixed(1)}%`}</td>
              <td class="num">${r.inputTokens === 0 ? "Out-only" : `${r.outputToInputRatio.toFixed(1)}x`}</td>
              <td class="num">${fmtUsd(r.netUsd)}</td>
              <td class="mono-xs muted">${esc(r.engineeringFix)}</td>
            </tr>`
            )
            .join("");

    $("combined-tbody").innerHTML =
      d.combinedModels.length === 0
        ? `<tr><td colspan="7" class="muted">No model usage detected.</td></tr>`
        : d.combinedModels
            .map(
              (m) => `
            <tr>
              <td><strong class="mono-xs">${esc(m.model)}</strong></td>
              <td>${m.hasVertex ? '<span class="badge badge-info">Vertex</span> ' : ""}${m.hasGeminiApi ? '<span class="badge badge-purple">Gemini API</span>' : ""}</td>
              <td class="num">${fmtTok(m.totalInput)}</td>
              <td class="num">${fmtTok(m.totalOutput)}</td>
              <td class="num">${fmtUsd(m.grossUsd)}</td>
              <td class="num"><strong>${fmtUsd(m.netUsd)}</strong></td>
              <td class="num">${m.sharePct.toFixed(1)}%</td>
            </tr>`
            )
            .join("");

    $("vertex-tbody").innerHTML =
      d.models.length === 0
        ? `<tr><td colspan="7" class="muted">No Vertex AI traffic in this window.</td></tr>`
        : d.models
            .map(
              (m) => `
            <tr>
              <td><strong class="mono-xs">${esc(m.model)}</strong></td>
              <td><span class="mono-xs sensitive-id">${esc(m.projects.join(", "))}</span></td>
              <td class="num">${fmtInt(m.requests)}</td>
              <td class="num">${m.rate429Pct.toFixed(1)}%</td>
              <td class="num">${m.ttftP95Ms ? `${Math.round(m.ttftP95Ms)}ms` : "—"}</td>
              <td class="num">${fmtTok(m.totalTokens)}</td>
              <td class="num"><strong>${fmtUsd(m.netUsd)}</strong></td>
            </tr>`
            )
            .join("");

    const gs = d.aiStudio.summary;
    $("gem-reqs").textContent = fmtInt(gs.totalRequests);
    $("gem-429").textContent = `${fmtInt(gs.req429)} (${gs.rate429Pct.toFixed(1)}%)`;
    $("gem-tokens").textContent = fmtTok(gs.totalTokens);
    $("gem-net").textContent = fmtUsd(gs.estNetUsd);
    $("aistudio-tbody").innerHTML =
      d.aiStudio.costByModel.length === 0
        ? `<tr><td colspan="6" class="muted">No Gemini API token usage in this window.</td></tr>`
        : d.aiStudio.costByModel
            .map(
              (g) => `
            <tr>
              <td><strong class="mono-xs">${esc(g.model)}</strong></td>
              <td><span class="mono-xs sensitive-id">${esc(g.projects.join(", "))}</span></td>
              <td class="num">${fmtTok(g.inputTokens)}</td>
              <td class="num">${fmtTok(g.outputTokens)}</td>
              <td class="num">${fmtUsd(g.estGrossUsd)}</td>
              <td class="num"><strong>${fmtUsd(g.estNetUsd)}</strong></td>
            </tr>`
            )
            .join("");

    $("cloudrun-tbody").innerHTML =
      d.cloudRunServices.length === 0
        ? `<tr><td colspan="6" class="muted">No Cloud Run service traffic in this window.</td></tr>`
        : d.cloudRunServices
            .map(
              (c) => `
            <tr>
              <td><strong class="mono-xs">${esc(c.service)}</strong></td>
              <td><span class="mono-xs sensitive-id">${esc(c.project)}</span></td>
              <td class="mono-xs">${esc(c.location)}</td>
              <td class="num">${fmtInt(c.requests)}</td>
              <td class="num">${fmtInt(c.errors5xx)}</td>
              <td class="num">${c.billableInstanceHours.toFixed(2)}h</td>
            </tr>`
            )
            .join("");
  }

  function buildQueryParams(extra = {}) {
    const params = new URLSearchParams({
      hours: String(state.hours),
      project: state.project,
      implicitCachePct: String(state.implicitCachePct),
    });
    if (state.customStart && state.customEnd) {
      params.set("start", state.customStart);
      params.set("end", state.customEnd);
    }
    for (const [k, v] of Object.entries(extra)) {
      params.set(k, v);
    }
    return params;
  }

  function updateExportLinks() {
    const q = buildQueryParams().toString();
    $("export-csv-btn").setAttribute("href", `/api/export.csv?${q}`);
    $("export-json-btn").setAttribute("href", `/api/export.json?${q}`);
  }

  async function fetchTelemetry(forceRefresh = false) {
    if (activeFetchController) activeFetchController.abort();
    const controller = new AbortController();
    activeFetchController = controller;

    $("status-dot").className = "status-dot loading";
    $("sync-label").textContent = "Syncing…";
    updateExportLinks();

    const params = buildQueryParams(forceRefresh ? { refresh: "1" } : {});

    try {
      const resp = await fetch(`/api/telemetry?${params.toString()}`, {
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (resp.status === 401) {
        state.authenticated = false;
        updateAuthVisibility();
        return;
      }
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.message || `HTTP ${resp.status}`);

      if (Array.isArray(data.projects)) {
        const merged = new Set(state.knownProjects);
        for (const p of data.projects) {
          if (p?.project) merged.add(p.project);
        }
        state.knownProjects = [...merged];
        renderProjectPills();
      }
      state.data = data;
      renderDashboard(data);
      $("status-dot").className = "status-dot";
      $("sync-label").textContent = "Synced";
    } catch (err) {
      if (err && err.name === "AbortError") return;
      $("status-dot").className = "status-dot error";
      $("sync-label").textContent = "Error";
      const warnEl = $("warn-banner");
      warnEl.classList.remove("hidden");
      warnEl.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  function updateAuthVisibility() {
    const showApp = !state.authRequired || state.authenticated;
    $("auth-gate").classList.toggle("hidden", showApp);
    $("app-shell").classList.toggle("hidden", !showApp);
    $("logout-btn").classList.toggle("hidden", !state.authRequired);
  }

  function setCachePct(val, triggerFetch = true) {
    const pct = Math.max(0, Math.min(99, Math.round(Number(val) || 0)));
    state.implicitCachePct = pct;
    syncCacheControls(pct);
    if (triggerFetch) fetchTelemetry(false);
  }

  async function init() {
    applyThemeAndPrivacy();

    $("theme-toggle").addEventListener("click", () => {
      state.theme = state.theme === "dark" ? "light" : "dark";
      safeWriteStorage("gbm_theme", state.theme);
      applyThemeAndPrivacy();
    });

    $("privacy-toggle").addEventListener("click", () => {
      state.privacyBlur = !state.privacyBlur;
      safeWriteStorage("gbm_privacy", state.privacyBlur ? "blur" : "off");
      applyThemeAndPrivacy();
    });

    $("refresh-btn").addEventListener("click", () => fetchTelemetry(true));

    $("window-switcher").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-hours]");
      if (!btn) return;
      state.hours = Number(btn.getAttribute("data-hours")) || 24;
      state.customStart = "";
      state.customEnd = "";
      $("date-start").value = "";
      $("date-end").value = "";
      $("date-clear").classList.add("hidden");
      document.querySelectorAll("#window-switcher button").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      fetchTelemetry(false);
    });

    $("date-apply").addEventListener("click", () => {
      const s = $("date-start").value;
      const e = $("date-end").value;
      if (!s || !e) return;
      state.customStart = s;
      state.customEnd = e;
      $("date-clear").classList.remove("hidden");
      document.querySelectorAll("#window-switcher button").forEach((b) => {
        b.classList.remove("active");
        b.setAttribute("aria-pressed", "false");
      });
      fetchTelemetry(false);
    });

    $("date-clear").addEventListener("click", () => {
      state.customStart = "";
      state.customEnd = "";
      $("date-start").value = "";
      $("date-end").value = "";
      $("date-clear").classList.add("hidden");
      document.querySelectorAll("#window-switcher button").forEach((b) => {
        const active = Number(b.getAttribute("data-hours")) === state.hours;
        b.classList.toggle("active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      fetchTelemetry(false);
    });

    $("project-pills").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-project]");
      if (!btn) return;
      state.project = btn.getAttribute("data-project") || "all";
      renderProjectPills();
      fetchTelemetry(false);
    });

    document.querySelectorAll("#sidebar-nav, #mobile-dock").forEach((nav) => {
      nav.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-page]");
        if (btn) setActivePage(btn.getAttribute("data-page"));
      });
    });

    $("cache-slider").addEventListener("input", (e) => setCachePct(e.target.value, false));
    $("mob-cache-slider").addEventListener("input", (e) => setCachePct(e.target.value, false));
    $("cache-slider").addEventListener("change", (e) => setCachePct(e.target.value, true));
    $("mob-cache-slider").addEventListener("change", (e) => setCachePct(e.target.value, true));
    document.querySelectorAll("#cache-presets, #mob-cache-presets").forEach((grp) => {
      grp.addEventListener("click", (e) => {
        const b = e.target.closest("button[data-pct]");
        if (b) setCachePct(b.getAttribute("data-pct"), true);
      });
    });
    $("runway-scenarios").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-sim]");
      if (b) setCachePct(b.getAttribute("data-sim"), true);
    });

    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => {
        if (state.activePage === "summary" && state.data) renderSummaryChart(state.data);
      });
      ro.observe($("summary-chart"));
    }

    $("auth-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      $("auth-error").classList.add("hidden");
      const submitBtn = $("auth-submit");
      submitBtn.disabled = true;
      try {
        const resp = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ passcode: $("passcode-input").value }),
        });
        if (!resp.ok) {
          const err = await resp.json().catch(() => ({}));
          $("auth-error").textContent = err.message || "Authentication failed.";
          $("auth-error").classList.remove("hidden");
          return;
        }
        $("passcode-input").value = "";
        state.authenticated = true;
        updateAuthVisibility();
        fetchTelemetry(true);
      } finally {
        submitBtn.disabled = false;
      }
    });

    $("logout-btn").addEventListener("click", async () => {
      await fetch("/api/auth/logout", { method: "POST" });
      state.authenticated = false;
      updateAuthVisibility();
    });

    try {
      const statusResp = await fetch("/api/auth/status", { credentials: "same-origin" });
      if (!statusResp.ok) throw new Error(`Auth status check failed (HTTP ${statusResp.status})`);
      const status = await statusResp.json();
      state.authRequired = Boolean(status.authRequired);
      state.authenticated = Boolean(status.authenticated);
      if (status.defaults?.implicitCachePct !== undefined) {
        state.implicitCachePct = status.defaults.implicitCachePct;
        syncCacheControls(state.implicitCachePct);
      }
      updateAuthVisibility();
      if (!state.authRequired || state.authenticated) {
        if (status.configuredProjects === 0) {
          const warnEl = $("warn-banner");
          warnEl.classList.remove("hidden");
          warnEl.textContent =
            "No Google Cloud projects configured yet. Restart with --projects your-gcp-project-id or set GCP_BUDGET_PROJECTS.";
          $("sync-label").textContent = "Unconfigured";
        } else {
          fetchTelemetry(false);
        }
      }
    } catch (err) {
      $("app-shell").classList.remove("hidden");
      const warnEl = $("warn-banner");
      warnEl.classList.remove("hidden");
      warnEl.textContent = `Startup error: ${err instanceof Error ? err.message : String(err)}`;
      $("status-dot").className = "status-dot error";
      $("sync-label").textContent = "Offline";
    }
  }

  init();
})();
