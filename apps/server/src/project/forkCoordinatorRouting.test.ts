import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { type ServerProvider } from "@t3tools/contracts/server";
import { type ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_FORK_ROUTING_POOLS, type ForkTaskType } from "@t3tools/contracts/forkCoordinator";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import type * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  forkRoutingUsageSnapshot,
  recommendForkRoute,
  refreshForkRoutingProviders,
} from "./forkCoordinatorRouting.ts";

const projectId = ProjectId.make("routing-project");
const now = Date.parse("2026-11-22T12:00:00Z");
const checkedAt = "2026-11-22T11:59:00Z";
const resetsAt = "2026-11-25T22:00:00Z";
const codex = ProviderInstanceId.make("codex");
const spareCodex = ProviderInstanceId.make("spare-codex");
const claude = ProviderInstanceId.make("claudeAgent");
const spareClaude = ProviderInstanceId.make("claudeAgent-work");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const claudeAlias = ProviderDriverKind.make("claude");
const codexDriver = ProviderDriverKind.make("codex");
const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [spareClaude]: { driver: claudeDriver, config: {}, enabled: true },
    [spareCodex]: { driver: codexDriver, config: {}, enabled: true },
  },
  forkCoordinatorRouting: {
    excludedDrivers: [],
    excludedInstances: [],
    pools: DEFAULT_FORK_ROUTING_POOLS,
  },
};
const fable = { instanceId: claude, model: "claude-fable-5-2" };
const sol = { instanceId: codex, model: "gpt-6-2-sol" };
const spare = { ...sol, instanceId: spareCodex };

const provider = (
  selection: typeof fable,
  windows?: readonly ServerProviderUsageWindow[],
  sampledAt = checkedAt,
): ServerProvider => ({
  instanceId: selection.instanceId,
  driver:
    selection.instanceId === claude || selection.instanceId === spareClaude
      ? claudeDriver
      : codexDriver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: {
    status: "authenticated",
    label: selection.model === fable.model ? "Claude Ultra" : "ChatGPT Pro 200",
  },
  checkedAt: sampledAt,
  models: [{ slug: selection.model, name: selection.model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...(windows === undefined ? {} : { usageLimits: { checkedAt: sampledAt, windows } }),
});

const weekly = (id: string, usedPercent: number): ServerProviderUsageWindow => ({
  id,
  label: id === "seven_day_fable" ? "Weekly · Fable" : "Weekly",
  kind: "weekly",
  usedPercent,
  resetsAt,
});

describe("fork subscription routing", () => {
  it.each([claudeAlias, claudeDriver])(
    "excludes all Claude accounts with policy driver %s",
    (driver) => {
      const windows = [weekly("seven_day", 96), weekly("seven_day_fable", 77)];
      const accounts = [
        provider(fable, windows),
        provider({ ...fable, instanceId: spareClaude }, windows),
      ];
      const input = {
        providers: [...accounts, provider(sol, [weekly("secondary", 51)])],
        settings: {
          ...settings,
          forkCoordinatorRouting: {
            excludedDrivers: [driver],
            excludedInstances: [],
            pools: DEFAULT_FORK_ROUTING_POOLS,
          },
        },
        projectId,
        now,
      };
      for (const account of accounts) {
        expect(forkRoutingUsageSnapshot({ ...input, provider: account })).toMatchObject({
          state: "excluded",
          planLabel: "Claude Ultra",
          windows: [
            { label: "Weekly", remainingPercent: 4, resetsAt },
            { label: "Weekly · Fable", modelScope: "Fable", remainingPercent: 23, resetsAt },
          ],
        });
      }
      expect(recommendForkRoute(input).selection).toEqual(sol);
      expect(
        recommendForkRoute({ ...input, target: { driverKind: claudeDriver } }).selection,
      ).toBeNull();
    },
  );

  it("matches the legacy target alias to a configured Claude account", () => {
    const windows = [weekly("seven_day", 96), weekly("seven_day_fable", 77)];
    expect(
      recommendForkRoute({
        providers: [provider({ ...fable, instanceId: spareClaude }, windows)],
        settings,
        projectId,
        now,
        target: { driverKind: claudeAlias, model: fable.model },
      }).selection,
    ).toEqual({ ...fable, instanceId: spareClaude });
  });

  it.each([
    ["shared Claude exhausted", [weekly("seven_day", 100), weekly("seven_day_fable", 77)], null],
    ["Fable exhausted", [weekly("seven_day", 46), weekly("seven_day_fable", 100)], null],
    ["Fable meter missing", [weekly("seven_day", 46)], null],
    ["both windows open", [weekly("seven_day", 96), weekly("seven_day_fable", 77)], 4],
  ] as const)("checks the requested Fable account when %s", (_, windows, remaining) => {
    const result = recommendForkRoute({
      providers: [provider(fable, windows), provider(sol, [weekly("secondary", 46)])],
      settings,
      projectId,
      now,
      target: { providerInstanceId: claude, model: fable.model },
    });
    expect(result.selection).toEqual(remaining === null ? null : fable);
    expect(result.limitingWindow?.remainingPercent ?? null).toBe(remaining);
  });

  it.each([
    ["exhausted", provider(sol, [weekly("secondary", 100)])],
    ["missing usage", provider(sol)],
    ["stale", provider(sol, [weekly("secondary", 46)], "2026-11-22T09:00:00Z")],
    ["past reset", provider(sol, [{ ...weekly("secondary", 100), resetsAt: checkedAt }])],
    ["missing model", { ...provider(sol, [weekly("secondary", 46)]), models: [] }],
  ] as const)("uses another account for automatic routing when the primary is %s", (_, primary) => {
    const input = {
      settings,
      projectId,
      now,
      providers: [primary, provider(spare, [weekly("secondary", 46)])],
      defaultSelection: sol,
      fallbackSelection: spare,
    };
    expect(recommendForkRoute(input).selection).toEqual(spare);
    const refused = recommendForkRoute({
      ...input,
      target: { providerInstanceId: codex, model: sol.model },
    });
    expect(refused.selection).toBeNull();
    expect(refused.reason).toContain(codex);
    expect(refused.reason).toContain(sol.model);
  });

  it("rejects the configured fallback when its instance is excluded", () => {
    expect(
      recommendForkRoute({
        providers: [
          provider(sol, [weekly("secondary", 100)]),
          provider(spare, [weekly("secondary", 46)]),
        ],
        settings: {
          ...settings,
          forkCoordinatorRouting: {
            excludedDrivers: [],
            excludedInstances: [spareCodex],
            pools: DEFAULT_FORK_ROUTING_POOLS,
          },
        },
        projectId,
        now,
        defaultSelection: sol,
        fallbackSelection: spare,
      }).selection,
    ).toBeNull();
  });

  effectIt.effect(
    "checks the provider when the usage refresh returns the startup placeholder",
    () =>
      Effect.gen(function* () {
        let stored: ServerProvider = provider(sol);
        const registry = {
          getProviders: Effect.sync(() => [stored]),
          refreshUsageLimits: () =>
            Effect.sync(() => {
              stored = { ...stored, installed: false, status: "warning" };
            }),
          refreshInstance: () =>
            Effect.sync(() => {
              stored = provider(sol, [weekly("secondary", 46)]);
              return [stored];
            }),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"];
        const input = { settings, projectId, providers: [stored], defaultSelection: sol };
        const refreshed = yield* refreshForkRoutingProviders(registry, input);
        expect(recommendForkRoute({ ...input, ...refreshed, now }).selection).toEqual(sol);
      }),
  );

  const opencode = ProviderInstanceId.make("opencode");
  const antigravity = ProviderInstanceId.make("antigravity");
  const grokBuild = ProviderInstanceId.make("cursor");
  const fx = ProviderInstanceId.make("fx");
  const otherProvider = (
    instanceId: ProviderInstanceId,
    driver: string,
    model: string,
    extra: Partial<ServerProvider> = {},
  ): ServerProvider => ({
    ...provider({ instanceId, model }),
    driver: ProviderDriverKind.make(driver),
    auth: { status: "unknown" },
    ...extra,
  });
  const withPool = (
    taskType: ForkTaskType,
    models: readonly (readonly [string, string])[],
    extra: { minRemainingPercent?: number; allowPayPerToken?: boolean } = {},
  ) => ({
    ...settings,
    providerInstances: {
      ...settings.providerInstances,
      [opencode]: { driver: ProviderDriverKind.make("opencode"), config: {}, enabled: true },
      [antigravity]: { driver: ProviderDriverKind.make("antigravity"), config: {}, enabled: true },
      [grokBuild]: { driver: ProviderDriverKind.make("cursor"), config: {}, enabled: true },
      [fx]: { driver: ProviderDriverKind.make("fx"), config: {}, enabled: true },
    },
    forkCoordinatorRouting: {
      excludedDrivers: [],
      excludedInstances: [],
      pools: [
        ...DEFAULT_FORK_ROUTING_POOLS.filter((pool) => pool.taskType !== taskType),
        {
          taskType,
          models: models.map(([driver, model]) => ({
            driver: ProviderDriverKind.make(driver),
            model,
          })),
          minRemainingPercent: extra.minRemainingPercent ?? 0,
          allowPayPerToken: extra.allowPayPerToken ?? false,
        },
      ],
    },
  });

  it("routes to any listed provider, preferring known headroom over unknown", () => {
    const kimi = otherProvider(opencode, "opencode", "moonshot/kimi-k3", {
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "unsupported" } },
    });
    const gemini = otherProvider(antigravity, "antigravity", "gemini-4-pro", {
      auth: { status: "authenticated" },
      usageLimits: { checkedAt, windows: [weekly("weekly", 70)] },
    });
    const input = {
      settings: withPool("build", [
        ["opencode", "moonshot/*"],
        ["antigravity", "gemini-*"],
      ]),
      projectId,
      now,
      providers: [kimi, gemini],
    };
    const metered = recommendForkRoute(input);
    expect(metered.selection).toEqual({ instanceId: antigravity, model: "gemini-4-pro" });
    expect(metered.taskType).toBe("build");
    expect(metered.limitingWindow?.remainingPercent).toBe(30);

    const exhausted = { ...gemini, usageLimits: { checkedAt, windows: [weekly("weekly", 100)] } };
    const unknown = recommendForkRoute({ ...input, providers: [kimi, exhausted] });
    expect(unknown.selection).toEqual({ instanceId: opencode, model: "moonshot/kimi-k3" });
    expect(unknown.reason).toContain("headroom is unknown");
  });

  it("routes by the default pools to a model on any connected provider", () => {
    const neon = otherProvider(antigravity, "antigravity", "gemini-4-neon", {
      auth: { status: "authenticated" },
      usageLimits: { checkedAt, windows: [weekly("weekly", 40)] },
    });
    const custom = withPool("build", []);
    const work = ProviderInstanceId.make("antigravity-work");
    const defaults = {
      ...custom,
      providerInstances: {
        ...custom.providerInstances,
        [work]: { driver: ProviderDriverKind.make("antigravity"), config: {}, enabled: true },
      },
      forkCoordinatorRouting: { ...custom.forkCoordinatorRouting, pools: [] },
    };
    const route = recommendForkRoute({
      settings: defaults,
      projectId,
      now,
      providers: [neon],
      taskType: "build",
    });
    expect(route.selection).toEqual({ instanceId: antigravity, model: "gemini-4-neon" });

    const roomier = otherProvider(work, "antigravity", "gemini-4-neon", {
      auth: { status: "authenticated" },
      usageLimits: { checkedAt, windows: [weekly("weekly", 10)] },
    });
    const both = recommendForkRoute({
      settings: defaults,
      projectId,
      now,
      providers: [neon, roomier],
      taskType: "build",
      defaultSelection: route.selection,
    });
    expect(both.selection?.instanceId).toBe(work);

    // OpenCode relays many upstreams, so a pattern for any provider skips its non-Go models,
    // even when a Console spend limit reports headroom or the task names only the model.
    const zen = otherProvider(opencode, "opencode", "opencode/gemini-4-neon", {
      auth: { status: "authenticated" },
      usageLimits: { checkedAt, windows: [weekly("budget_all", 10)] },
    });
    for (const target of [undefined, { model: "opencode/gemini-4-neon" }]) {
      const refused = recommendForkRoute({
        settings: defaults,
        projectId,
        now,
        providers: [zen],
        taskType: "build",
        ...(target && { target }),
      });
      expect(refused.selection).toBeNull();
      expect(refused.reason).toContain("List OpenCode by name in the Build pool");
    }
    const named = recommendForkRoute({
      settings: withPool("build", [["opencode", "*"]]),
      projectId,
      now,
      providers: [zen],
    });
    expect(named.selection).toEqual({ instanceId: opencode, model: "opencode/gemini-4-neon" });
    const spent = { ...zen, usageLimits: { checkedAt, windows: [weekly("budget_all", 100)] } };
    expect(
      recommendForkRoute({
        settings: withPool("build", [["opencode", "*"]]),
        projectId,
        now,
        providers: [spent],
      }).selection,
    ).toBeNull();

    // fx serves Vercel AI Gateway models beside subscription ones and reports no allowance.
    const gateway = otherProvider(fx, "fx", "gateway:anthropic/claude-sonnet-5.5", {
      auth: { status: "authenticated" },
    });
    expect(
      recommendForkRoute({
        settings: defaults,
        projectId,
        now,
        providers: [gateway],
        taskType: "build",
      }).reason,
    ).toContain("may bill per use");
  });

  it("judges each model by its own allowance bucket", () => {
    const gemini = otherProvider(antigravity, "antigravity", "gemini-4-pro", {
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt,
        windows: [weekly("gemini-weekly", 15), weekly("3p-weekly", 100)],
      },
    });
    const picked = recommendForkRoute({
      settings: withPool("build", [["antigravity", "*"]], { minRemainingPercent: 20 }),
      projectId,
      now,
      providers: [gemini],
    });
    expect(picked.selection).toEqual({ instanceId: antigravity, model: "gemini-4-pro" });
    expect(picked.limitingWindow?.remainingPercent).toBe(85);
  });

  it("routes to a custom model the pool names exactly", () => {
    const custom = otherProvider(opencode, "opencode", "local/qwen-coder");
    const listed = { ...custom, models: [{ ...custom.models[0]!, isCustom: true }] };
    const input = { projectId, now, providers: [listed] };
    expect(
      recommendForkRoute({
        ...input,
        settings: withPool("build", [["opencode", "local/qwen-coder"]]),
      }).selection,
    ).toEqual({ instanceId: opencode, model: "local/qwen-coder" });
    expect(
      recommendForkRoute({ ...input, settings: withPool("build", [["opencode", "*"]]) }).selection,
    ).toBeNull();
  });

  it("only picks models the pool lists and respects its minimum", () => {
    const input = {
      settings: withPool("build", [["codex", "*sol*"]], { minRemainingPercent: 50 }),
      projectId,
      now,
      providers: [
        provider(sol, [weekly("secondary", 60)]),
        provider(fable, [weekly("seven_day", 10), weekly("seven_day_fable", 10)]),
      ],
    };
    const refused = recommendForkRoute(input);
    expect(refused.selection).toBeNull();
    expect(refused.reason).toContain("below the Build pool's 50% minimum");

    // The pool does not list Fable, but a model the user picks still works.
    expect(
      recommendForkRoute({ ...input, target: { providerInstanceId: claude, model: fable.model } })
        .selection,
    ).toEqual(fable);
  });

  it.each(["api-key", "api_key", "gemini-api-key", "agent-platform"])(
    "treats a %s sign-in as pay-per-token",
    (type) => {
      const grok = otherProvider(grokBuild, "cursor", "grok-5", {
        auth: { status: "authenticated", type },
        usageLimits: { checkedAt, windows: [weekly("apiPercentUsed", 10)] },
      });
      const refused = recommendForkRoute({
        settings: withPool("build", [["cursor", "*"]]),
        projectId,
        now,
        providers: [grok],
      });
      expect(refused.selection).toBeNull();
      expect(refused.reason).toContain("does not allow pay-per-token accounts");
    },
  );

  it("keeps pay-per-token accounts out unless the pool allows them", () => {
    const apiKey: ServerProvider = {
      ...provider(sol),
      auth: { status: "authenticated", type: "apiKey" },
    };
    const input = { projectId, now, providers: [apiKey] };
    const refused = recommendForkRoute({ ...input, settings: withPool("build", [["codex", "*"]]) });
    expect(refused.selection).toBeNull();
    expect(refused.reason).toContain("does not allow pay-per-token accounts");

    const payPerToken = withPool("build", [["codex", "*"]], { allowPayPerToken: true });
    const allowed = recommendForkRoute({ ...input, settings: payPerToken });
    expect(allowed.selection).toEqual(sol);
    expect(allowed.reason).toContain("Pay-per-token account (an API key)");

    // A subscription with allowance still wins.
    expect(
      recommendForkRoute({
        ...input,
        settings: payPerToken,
        providers: [apiKey, provider(spare, [weekly("secondary", 95)])],
      }).selection,
    ).toEqual(spare);

    // A coordinator can name the model or the account, so the switch still applies.
    const exhausted = provider(spare, [weekly("secondary", 100)]);
    for (const target of [
      { model: sol.model },
      { providerInstanceId: sol.instanceId, model: sol.model },
    ]) {
      const named = { ...input, providers: [apiKey, exhausted], target };
      expect(
        recommendForkRoute({ ...named, settings: withPool("build", [["codex", "*"]]) }).selection,
      ).toBeNull();
      expect(recommendForkRoute({ ...named, settings: payPerToken }).selection).toEqual(sol);
    }
  });

  it.each([
    ["the Build pool that chose it", { taskType: "build" as const }, null],
    ["the user who chose it", { taskType: null }, sol],
  ])("rechecks a later turn on a now pay-per-token account by %s", (_, recheck, expected) => {
    const apiKey: ServerProvider = {
      ...provider(sol),
      auth: { status: "authenticated", type: "apiKey" },
    };
    const turn = recommendForkRoute({
      settings: withPool("quick", [["codex", "*"]], { allowPayPerToken: true }),
      projectId,
      now,
      providers: [apiKey],
      recheck,
      target: { providerInstanceId: codex, model: sol.model },
    });
    expect(turn.selection).toEqual(expected);
    if (expected === null) expect(turn.reason).toContain("bills per use");
  });

  it("stops an unrecorded later turn even when one pool allows pay-per-token", () => {
    const turn = recommendForkRoute({
      settings: withPool("quick", [["codex", "*"]], { allowPayPerToken: true }),
      projectId,
      now,
      providers: [{ ...provider(sol), auth: { status: "authenticated", type: "apiKey" } }],
      recheck: "unrecorded",
      target: { providerInstanceId: codex, model: sol.model },
    });
    expect(turn.selection).toBeNull();
    expect(turn.reason).toContain("no record of which pool chose it");
  });

  it("limits a Grok Build account by its overall figure when it reports one bucket or none", () => {
    const grok = (total: number, ...buckets: ServerProviderUsageWindow[]) =>
      otherProvider(grokBuild, "cursor", "grok-5", {
        auth: { status: "authenticated" },
        usageLimits: { checkedAt, windows: [...buckets, weekly("totalPercentUsed", total)] },
      });
    const input = { settings: withPool("build", [["cursor", "*"]]), projectId, now };
    const picked = recommendForkRoute({ ...input, providers: [grok(40)] });
    expect(picked.selection).toEqual({ instanceId: grokBuild, model: "grok-5" });
    expect(picked.limitingWindow?.remainingPercent).toBe(60);
    expect(recommendForkRoute({ ...input, providers: [grok(100)] }).selection).toBeNull();
    const reserve = withPool("build", [["cursor", "*"]], { minRemainingPercent: 10 });
    const oneBucket = grok(95, weekly("autoPercentUsed", 20));
    expect(
      recommendForkRoute({ ...input, settings: reserve, providers: [oneBucket] }).selection,
    ).toBeNull();
  });

  it("escalates a failed task to the next stronger pool and says why", () => {
    const astra = { instanceId: spareCodex, model: "gpt-6-2-astra" };
    const input = {
      // The default Plan pool leaves flagships out; a user who wants escalation to reach one adds it.
      settings: withPool("plan", [["codex", "*astra*"]]),
      projectId,
      now,
      providers: [
        provider(sol, [weekly("secondary", 40)]),
        provider(astra, [weekly("secondary", 40)]),
      ],
      taskType: "build" as const,
    };
    expect(recommendForkRoute(input).selection).toEqual(sol);
    const escalated = recommendForkRoute({
      ...input,
      escalationReason: "Tests still fail after two attempts",
    });
    expect(escalated.taskType).toBe("plan");
    expect(escalated.selection?.model).toBe(astra.model);
    expect(escalated.reason).toContain(
      "Plan pool, escalated from Build: Tests still fail after two attempts",
    );
  });

  it.each([
    ["Review the diff on this branch for correctness", "review"],
    ["Fix a typo in the README", "quick"],
  ] as const)("classifies the unlabeled task %j", (task, taskType) => {
    expect(
      recommendForkRoute({
        settings,
        projectId,
        now,
        providers: [provider(sol, [weekly("secondary", 40)])],
        task,
      }).taskType,
    ).toBe(taskType);
  });
});
