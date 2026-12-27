# Security Policy

## Security Model
`gemini-budget-monitor` is built for least-privilege, read-only Google Cloud financial telemetry:

- **Read-Only Cloud Monitoring Scope**: Uses Application Default Credentials (ADC) scoped strictly to `https://www.googleapis.com/auth/monitoring.read` (`roles/monitoring.viewer`). It never modifies Google Cloud resources or billing accounts.
- **Loopback-Only by Default, DNS Rebinding Defense & Fail-Closed Cloud Run Mode**: Local CLI and Pi extension runs bind strictly to `127.0.0.1` and reject non-loopback `Host` headers (`403`). Attempting to bind a non-loopback address (`0.0.0.0`) without `BUDGET_DASHBOARD_PASSCODE` terminates fail-closed at startup.
- **Hardened Passcode Sessions & CSRF Protection**: Protected mode signs `HttpOnly; SameSite=Strict` cookies with HMAC-SHA256 (verified MAC-then-check with `crypto.timingSafeEqual`), validates `Origin` / `Sec-Fetch-Site` headers and `application/json` content type on `POST` endpoints, and enforces bounded per-IP login rate limiting (trusting only proxy-appended rightmost `X-Forwarded-For` hops behind Cloud Run).
- **SSRF, Path Traversal & CSV Injection Defense**: Strictly validates Google Cloud project IDs (`/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/`), enforces an exact `monitoring.googleapis.com` hostname allowlist, bounds custom date windows to `<= 90` days, validates static paths with `path.relative`, and neutralizes spreadsheet formula prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`) in CSV exports.
- **DLP Redaction**: Error messages redact OAuth access/refresh tokens (`ya29.*`, `1//*`), Bearer tokens, Google API keys (`AIza*`, `AQ.*`), and PEM private keys.
- **Zero Third-Party Frontend Assets**: Ships self-hosted HTML/CSS/JS with a strict `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'; form-action 'self'; frame-ancestors 'none'`) and zero external CDN requests.
- **Minimal Supply Chain**: Only one runtime dependency (`google-auth-library`); HTTP serving uses Node.js built-in `node:http`.

## Reporting a Vulnerability
Please report security issues privately via GitHub Security Advisories at `https://github.com/mincasurong/gemini-budget-monitor/security/advisories/new`.
