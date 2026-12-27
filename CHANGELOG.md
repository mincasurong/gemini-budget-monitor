# Changelog

All notable changes to `gemini-budget-monitor` are documented in this file.

## [0.1.1] - 2026-04-20
### Changed
- Converted Dashboard Preview section in `README.md` to pure Markdown image links for clean rendering on both npmjs.com and GitHub, and republished to trigger fresh npm README indexing.

## [0.1.0] - 2026-04-20
### Added
- Multi-project real-time Google Cloud Monitoring v3 telemetry engine for **Vertex AI** (`aiplatform.googleapis.com`), **Gemini API / Google AI Studio** (`generativelanguage.googleapis.com`), and **Cloud Run** (`run.googleapis.com`) with retry/backoff and pagination warnings.
- Implicit prompt caching estimator comparing **0% Gross Ceiling** against interactive **0–99% Est. Net Spend** (default `90%`) and longest-prefix boundary model pricing with `~/.gemini-budget-monitor/models.json` overrides.
- **Credit Runway & Burn-Rate Tracker** with 5-tier cache-hit scenario simulator and automated cost optimization recommendations.
- **Per-`(project, model)` Efficiency Leaderboard**, `>5%` HTTP `429` spike diagnostics, output-to-input token ratio flags, and bucket spend/429 anomaly alerts.
- Zero-dependency `node:http` responsive web dashboard (`360px` mobile-first fit, WCAG AA contrast, custom date range picker, Light/Dark mode, default-ON Privacy Blur, RFC 4180 formula-safe CSV/JSON export, strict `style-src 'self'` CSP, DNS rebinding and CSRF protection).
- Standalone CLI (`gemini-budget-monitor` / `gbm` supporting `serve`, `report`, `config`, `--version`) and native **Pi Coding Agent** package extension (`/budget` command + `gcp_budget` tool).
- Automated confidentiality & public GA model catalog gate (`npm run check:confidentiality`) scanning source, `dist/`, and full git history, plus GitHub Actions CI and npm provenance release workflows.
