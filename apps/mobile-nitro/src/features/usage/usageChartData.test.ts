import type { UsageProviderKind } from "@t3tools/contracts/usage";
import type { DailyTotals } from "@t3tools/shared/usageMerge";
import { describe, expect, it } from "vite-plus/test";

import { buildChartDays } from "./usageChartData.ts";

function day(
  date: string,
  byProvider: Partial<Record<UsageProviderKind, { costUsd: number; totalTokens: number }>>,
): DailyTotals {
  const entries = Object.entries(byProvider) as [
    UsageProviderKind,
    { costUsd: number; totalTokens: number },
  ][];
  return {
    day: date,
    costUsd: entries.reduce((sum, [, entry]) => sum + entry.costUsd, 0),
    totalTokens: entries.reduce((sum, [, entry]) => sum + entry.totalTokens, 0),
    byProvider: new Map(entries),
  } as DailyTotals;
}

describe("buildChartDays", () => {
  const daily = [
    day("2026-11-01", {
      claude: { costUsd: 3, totalTokens: 100 },
      codex: { costUsd: 1, totalTokens: 300 },
    }),
    day("2026-11-03", { claude: { costUsd: 2, totalTokens: 0 } }),
  ];
  const days = ["2026-11-01", "2026-11-02", "2026-11-03"];

  it("preserves raw totals and provider breakdowns for scrubbing", () => {
    const buckets = buildChartDays(days, daily, "cost");
    expect(buckets).toEqual([
      {
        day: "2026-11-01",
        total: 4,
        values: [
          { provider: "codex", value: 1 },
          { provider: "claude", value: 3 },
        ],
      },
      { day: "2026-11-02", total: 0, values: [] },
      {
        day: "2026-11-03",
        total: 2,
        values: [{ provider: "claude", value: 2 }],
      },
    ]);
  });

  it("charts tokens independently of cost and leaves empty providers out", () => {
    expect(buildChartDays(days, daily, "tokens")).toEqual([
      {
        day: "2026-11-01",
        total: 400,
        values: [
          { provider: "codex", value: 300 },
          { provider: "claude", value: 100 },
        ],
      },
      { day: "2026-11-02", total: 0, values: [] },
      { day: "2026-11-03", total: 0, values: [] },
    ]);
  });
});
