import type { Event as SentryEvent } from "@sentry/react";
import { FORK_SENTRY_DSN } from "@t3tools/shared/forkSentry";

// The main bundle and its Sentry SDK can both be unavailable on the startup screen.
export async function sendStartupFeedback(input: {
  eventId: string;
  message: string;
  version: string;
  surface: "desktop" | "web";
}) {
  const dsn = new URL(FORK_SENTRY_DSN.web);
  const endpoint = new URL(`/api${dsn.pathname}/envelope/`, dsn.origin);
  endpoint.searchParams.set("sentry_key", dsn.username);
  endpoint.searchParams.set("sentry_version", "7");
  const event: SentryEvent = {
    type: "feedback",
    level: "info",
    event_id: input.eventId,
    timestamp: Date.now() / 1000,
    environment: import.meta.env.PROD ? "production" : "development",
    release: `t3-fork@${input.version}`,
    tags: { surface: input.surface },
    contexts: {
      feedback: {
        message: input.message,
        source: "startup",
      },
    },
  };
  const response = await fetch(endpoint, {
    method: "POST",
    body: [
      JSON.stringify({ event_id: input.eventId }),
      JSON.stringify({ type: "feedback" }),
      JSON.stringify(event),
    ].join("\n"),
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Sentry returned ${response.status}`);
}
