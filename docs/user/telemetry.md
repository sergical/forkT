# Product usage data and diagnostics

forkT starts with telemetry **Off** and ships without a collector address, so it sends no usage events to T3 Code. Crash reporting has separate controls.

## Product usage events

To send usage events to your own collector, set `FORKT_ANALYTICS_HOST` in the server environment, then choose **Minimal** or **Full** in **Settings → General → Privacy & telemetry**, or set `T3CODE_TELEMETRY_TIER=minimal|full`. Events are posted to `<host>/v2/events`. Without a collector address, Settings shows the level as locked Off.

On macOS, quit forkT and run `/Applications/forkT.app/Contents/MacOS/forkT` from the terminal where the variable is exported. Opening it from Finder does not import it from your shell.

Minimal events can include a hashed install ID, project and thread counts, provider, model, duration, and token counts. Full adds custom model names after filtering, more timing and crash counts, and automatic error reports without messages.

## Relay connection diagnostics

forkT builds include no connection tracing endpoint, so no traces are sent. To send them to your own collector, start the server with `T3CODE_RELAY_CLIENT_OTLP_TRACES_URL` (an `https://` address), `T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET` and `T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN` set, together with `T3CODE_TELEMETRY_TIER=minimal|full`. These traces describe connection timings, request paths, environment and thread IDs, and failures. On mobile, **Settings → Diagnostics → Send connection traces** controls the phone's preference separately from **Send crash reports**.

Set `DO_NOT_TRACK=1`, `T3CODE_TELEMETRY_ENABLED=false` or `T3CODE_TELEMETRY_TIER=off` to lock usage reporting and relay tracing off. Administrators can enforce this with [managed policy](./managed-policy.md#other-capabilities). Restart the desktop app or server after changing its environment.

## Report a startup problem

If forkT fails to start on desktop or web, open **More options if it keeps failing → Report a bug**. **Send report** sends your description, app version, and whether you used desktop or web privately to the forkT team through Sentry. You can also include the error details shown on screen. These can contain local file paths. Sending a report works with usage analytics and automatic crash reporting off.

## Agent feedback

Ask your agent to write up a bug or missing capability. Choose how reports are made in **Settings → Maintenance → Agent feedback**.

- **When I ask** (default) shows you a report when you ask for one. Nothing is sent until you approve it.
- **Off** disables feedback tools and `t3 feedback`.
- **Automatic** also lets agents report problems on their own. These reports can include the problem kind, tool or command name, error code, provider, and model. They exclude report and conversation text. This mode enables `t3 feedback` CLI reporting (up to 10 reports per hour).

A report you approve contains what the agent expected, what happened, and any workaround (up to 300 characters each), plus an outline of recent turns without their text. If you select **Include the conversation**, it also contains up to 16 KB of conversation text. A report sent without a card contains only the problem kind, the tool or command name, the error code when known, and the provider and model.

Before saving a report, forkT tries to remove your home folder, username, hostname, workspace paths, branch, project title, Git remotes, and secret-like strings. This is best effort, so read the preview. Reports are sent without your install ID or host details.

forkT keeps a copy of each report on your machine. See them with `t3 feedback list [--json]`. A report leaves your machine only when you have set a collector and telemetry is Minimal or Full. Otherwise the card says the report was not sent.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project and thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is not telemetry, and the telemetry level does not change it. Turn it off on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

This sends traces, metrics, and logs to a receiver that you run. It is separate from telemetry, and Off does not stop it.

Open **Settings → Maintenance → Diagnostics** (per environment), enter OTLP HTTP endpoints (for example `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to check the connection.

`T3CODE_OTLP_*_URL` and the standard `OTEL_EXPORTER_OTLP_*` variables override saved settings. For auth and protobuf, use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents.

Saved endpoints are sent without headers. For a receiver that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
