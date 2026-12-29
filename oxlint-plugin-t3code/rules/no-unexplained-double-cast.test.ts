import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-unexplained-double-cast");

describe("t3code/no-unexplained-double-cast", () => {
  rule.invalid(
    "reports a double cast with no reason",
    `export const sentry = (span: Span) => (span as unknown as { sentry: SentrySpan }).sentry;`,
  );

  rule.valid(
    "allows a double cast with a reason on the line above",
    `// The tracer returns its own span class, which the Tracer type hides.
     export const sentry = (span: Span) => (span as unknown as { sentry: SentrySpan }).sentry;`,
  );

  rule.valid(
    "allows narrowing instead of casting",
    `export const sentry = (span: Span) => {
       if (!(span instanceof SentryEffectSpan)) throw new Error("not a Sentry span");
       return span.sentry;
     };`,
  );
});
