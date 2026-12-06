# Product usage data and diagnostics

forkT starts with product usage analytics and relay connection tracing off. Crash reporting has separate controls.

## Product usage events

To send usage events to your own collector, set `T3CODE_TELEMETRY_ENABLED=true`, `FORKT_ANALYTICS_HOST`, and `FORKT_ANALYTICS_KEY` in the server environment. On macOS, quit forkT and run `/Applications/forkT.app/Contents/MacOS/forkT` from the terminal where those variables are exported. Opening it from Finder does not import custom collector credentials from your shell. forkT ships without a collector address or project key. Events can include a hashed install ID, project and thread counts, provider, model, duration, and token counts.

## Relay connection diagnostics

`T3CODE_TELEMETRY_ENABLED=true` also permits connection tracing when a relay tracing endpoint is configured. These traces describe connection timings, request paths, environment and thread IDs, and failures. On mobile, **Settings → Diagnostics → Send connection traces** controls the phone's preference separately from **Send crash reports**.

Set `DO_NOT_TRACK=1` or `T3CODE_TELEMETRY_ENABLED=false` to disable server usage reporting and relay tracing. Administrators can enforce this with [managed policy](./managed-policy.md#other-capabilities). Restart the desktop app or server after changing its environment.

## Report a startup problem

If forkT fails to start on desktop or web, open **More options if it keeps failing → Report a bug**. **Send report** sends your description, app version, and whether you used desktop or web privately to the forkT team through Sentry. You can also include the error details shown on screen. These can contain local file paths. Sending a report works with usage analytics and automatic crash reporting off.

## Agent feedback

Optional tool for agents to report T3 Code bugs or missing capabilities. Configure in **Settings → Labs → Agent feedback**:

- **Off** (default): Feedback tools and `t3 feedback` are disabled.
- **When I ask**: Agents submit a report only when you ask, shown as an interactive approval card before anything leaves your machine.
- **Automatic**: Also sends minimal automated reports (problem kind + tool/command name only—no text or conversation) when an agent hits a T3 tool failure; enables `t3 feedback` CLI reporting (up to 10/hour).

Approval cards show exact payloads (expected/actual/workaround, turn outline with no text, and optional **Include the conversation** up to 16 KB). File paths, usernames, hostnames, git remotes, and secret-like strings are scrubbed before saving, and reports use one-off random IDs. Inspect local reports with `t3 feedback list [--json]`.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of telemetry—turn it off directly on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf). Saved endpoints are sent without headers (neither `T3CODE_OTLP_HEADERS` nor `OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
