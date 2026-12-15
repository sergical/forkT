import { describe, expect, it } from "@effect/vitest";
import { FORK_SENTRY_DSN, forkSentryEnabled, sentryOtlpEndpoint } from "./forkSentry.ts";

describe("sentryOtlpEndpoint", () => {
  it("derives the project's OTLP endpoint and auth header from a DSN", () => {
    expect(sentryOtlpEndpoint("https://abc123@o1.ingest.us.sentry.io/42", "traces")).toEqual({
      url: "https://o1.ingest.us.sentry.io/api/42/integration/otlp/v1/traces",
      headers: { "x-sentry-auth": "sentry sentry_key=abc123" },
    });
    expect(sentryOtlpEndpoint(FORK_SENTRY_DSN.server, "logs")?.url).toMatch(
      /\/api\/4512471137976320\/integration\/otlp\/v1\/logs$/,
    );
  });

  it.each(["not a url", "https://o1.ingest.sentry.io/42", "https://key@o1.ingest.sentry.io/abc"])(
    "rejects %s",
    (dsn) => expect(sentryOtlpEndpoint(dsn, "traces")).toBeUndefined(),
  );
});

describe("forkSentryEnabled", () => {
  it.each([
    [undefined, false, false],
    ["0", true, false],
    ["1", false, true],
  ] as const)("setting %s with packaged=%s is %s", (setting, packaged, enabled) =>
    expect(forkSentryEnabled(setting, packaged)).toBe(enabled),
  );
});
