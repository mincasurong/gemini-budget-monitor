# gemini-budget-monitor

[![npm version](https://img.shields.io/npm/v/gemini-budget-monitor?style=for-the-badge)](https://www.npmjs.com/package/gemini-budget-monitor)
[![CI](https://img.shields.io/github/actions/workflow/status/mincasurong/gemini-budget-monitor/ci.yml?branch=main&style=for-the-badge&label=CI)](https://github.com/mincasurong/gemini-budget-monitor/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](https://opensource.org/licenses/MIT)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg?style=for-the-badge)](https://nodejs.org/)

![gemini-budget-monitor: Live Budget Telemetry for Vertex AI, Gemini API & Cloud Run](https://raw.githubusercontent.com/mincasurong/gemini-budget-monitor/main/docs/social-card.png)

Real-time **Google Cloud Vertex AI**, **Gemini API (Google AI Studio)**, and **Cloud Run** financial and operational telemetry dashboard, CLI, and native **Pi Coding Agent** extension.

Cloud Billing exports lag by 24–48 hours and Cloud Monitoring folds implicit-cached Gemini input tokens into a single raw `input` metric. `gemini-budget-monitor` queries live **Google Cloud Monitoring v3** time series via read-only ADC (`roles/monitoring.viewer`) to give you sub-minute visibility into spend, implicit-cache net estimates, credit runway, `>5%` HTTP `429` quota bursts, and Cloud Run compute.

---

## Dashboard Preview

<table>
  <tr>
    <td width="72%">
      <img src="https://raw.githubusercontent.com/mincasurong/gemini-budget-monitor/main/docs/dashboard-desktop.png" alt="gemini-budget-monitor desktop dashboard showing combined Vertex AI and Gemini API spend, implicit cache slider, credit runway, and automated cost advisor" />
    </td>
    <td width="28%">
      <img src="https://raw.githubusercontent.com/mincasurong/gemini-budget-monitor/main/docs/dashboard-mobile.png" alt="gemini-budget-monitor mobile 390px dark mode dashboard" />
    </td>
  </tr>
</table>

---

## Architecture

![gemini-budget-monitor real-time AI FinOps architecture](https://raw.githubusercontent.com/mincasurong/gemini-budget-monitor/main/docs/architecture.svg)

---

## Key Features
- **Live Multi-Project Telemetry**: Aggregates **Vertex AI** (`token_count`, `model_invocation_count`, P50/P95 TTFT & total E2E latency, HTTP `429` rates), **Gemini API / AI Studio** (`request_count`, quota input + output tokens), and **Cloud Run** (`request_count`, `billable_instance_time`) across one or more GCP projects.
- **Implicit Prompt Cache Estimator**: Side-by-side **0% Gross Ceiling** vs interactive **0–99% Est. Net Spend** (default `90%`) so heavy-context agent workloads are accurately modeled.
- **Credit Runway & Automated Cost Advisor**: Tracks daily burn vs grant runway, simulates 5 cache-hit tiers (`0%`, `50%`, `75%`, `90%`, `95%`), and generates actionable model-tiering, scale-to-zero, and retry-mitigation savings.
- **Model Efficiency & `>5%` 429 Spike Diagnostics**: Flags `(project, model)` pairs exceeding `5%` HTTP `429` rates or high output-to-input token ratios, plus bucket spend/429 anomaly alerts.
- **Minimal Supply Chain & Hardened Security**: Single runtime dependency (`google-auth-library`), built-in `node:http` server, loopback-only default (`127.0.0.1`) with DNS rebinding defense, fail-closed passcode gate for Cloud Run (`0.0.0.0`) with `SameSite=Strict` cookies and CSRF Origin checks, strict `style-src 'self'` CSP, CSV formula-injection neutralization, and default-ON **Privacy Blur**.
- **Native Pi Coding Agent Extension**: Registers both the `gcp_budget` LLM tool and `/budget` slash command (`/budget [hours]`, `/budget web`, `/budget stop`, `/budget setup`).

---

## Quick Start

### 1. Authenticate Read-Only ADC
Ensure your user or service account has `roles/monitoring.viewer` on each target GCP project:
```bash
gcloud auth application-default login
```

### 2. Launch the Local Web Dashboard (`npx`)
```bash
npx gemini-budget-monitor --projects your-gcp-project-id
# Or monitor multiple projects:
npx gemini-budget-monitor --projects proj-alpha,proj-beta --port 8080 --credit-grant 10000 --target-runway-days 365
```
Open `http://127.0.0.1:8080` in your browser.

### 3. Terminal Report (`Markdown` or `--json`)
```bash
npx gemini-budget-monitor report --projects your-gcp-project-id --hours 24
npx gemini-budget-monitor report --projects your-gcp-project-id --hours 168 --json
```
`--hours` accepts `1..2160` (up to 90 days). Project discovery falls back to `GCP_BUDGET_PROJECTS`, `GOOGLE_CLOUD_PROJECT`, `GCLOUD_PROJECT`, or `GCP_PROJECT`.

### 4. Install as a Native Pi Coding Agent Package
```bash
pi install npm:gemini-budget-monitor
```
Then inside `pi`:
```text
/budget setup --projects proj-alpha,proj-beta --credit-grant 10000 --target-runway-days 365
/budget 24
/budget web
/budget stop
```
Or ask your coding agent directly — the `gcp_budget` tool is automatically registered in Pi's prompt tool list.

---

## Custom / Enterprise Model Pricing
`gemini-budget-monitor` ships with publicly documented GA pricing rates (`gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.0-flash`, `gemini-2.5-flash-image`, `imagen-3.0-generate-002`, `claude-sonnet-4`, `llama-3.3-70b-instruct-maas`).

To add custom or negotiated model rates locally, create `~/.gemini-budget-monitor/models.json` (or override the config dir via `GEMINI_BUDGET_CONFIG_DIR`):
```json
{
  "my-custom-model": {
    "input": 1.5,
    "output": 7.5,
    "cacheRead": 0.15,
    "tier": "balanced",
    "implicitCacheEligible": true
  }
}
```

---

## Deploy to Google Cloud Run
When binding to `0.0.0.0` (Cloud Run default), `BUDGET_DASHBOARD_PASSCODE` is **required** (fail-closed). Ensure the Cloud Run service account has:
- `roles/monitoring.viewer` on every monitored GCP project
- `roles/secretmanager.secretAccessor` on the passcode secret

Note the `^;^` custom delimiter when passing comma-separated `GCP_BUDGET_PROJECTS` to `gcloud`:
```bash
gcloud run deploy gemini-budget-monitor \
  --source . \
  --project your-gcp-project-id \
  --region us-central1 \
  --allow-unauthenticated \
  --min-instances 0 \
  --max-instances 5 \
  --set-env-vars "^;^GCP_BUDGET_PROJECTS=proj-alpha,proj-beta;BUDGET_CREDIT_GRANT_USD=10000;BUDGET_TARGET_RUNWAY_DAYS=365" \
  --set-secrets "BUDGET_DASHBOARD_PASSCODE=budget-dashboard-passcode:latest"
```

---

## Verification & Confidentiality Gate
```bash
npm run verify      # typecheck + build + unit tests + check:confidentiality (incl. dist/ & git history)
npm audit --audit-level=low
npm pack --dry-run
```

## Companion Package
Looking for a hardened local protocol router connecting Pi, Claude Code, Codex, and OpenCode to Google Cloud's Gemini Platform? Check out [`gemini-platform-bridge`](https://github.com/mincasurong/gemini-platform-bridge).

## License
MIT
