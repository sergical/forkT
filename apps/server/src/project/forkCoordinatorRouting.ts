import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import { type ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpProviderCapability,
  type OrchestratorMcpTaskRole,
  type OrchestratorMcpTarget,
} from "@t3tools/contracts/orchestratorMcp";
import { type OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import {
  FORK_TASK_TYPES,
  forkPayPerTokenRoute,
  forkRoutingDriverKind,
  forkRoutingPool,
  forkRoutingPoolExactIndex,
  forkRoutingPoolIndex,
  isForkCoordinatorThreadId,
  isForkRoutingDriverExcluded,
  type ForkRoutingPool,
  type ForkTaskType,
} from "@t3tools/contracts/forkCoordinator";
import { ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  exhaustedUsageWindow,
  modelUsageWindows,
  remainingPercent,
  resolveNewThreadModelSelection,
} from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { windowLimitsModel } from "@t3tools/shared/usageLimits";
import { claudeUsageWindowModelScope } from "../provider/claudeUsageLimits.ts";

type RoutingUsage = NonNullable<OrchestratorMcpProviderCapability["routingUsage"]>;
type Headroom = NonNullable<RoutingUsage["headroom"]>;
type RoutingEligibility = Pick<RoutingUsage, "state" | "checkedAt" | "limitingWindow"> & {
  readonly reason?: string;
  readonly refresh?: "provider" | "usage" | undefined;
  readonly headroom?: Headroom;
  readonly billing?: string;
  /** Set when the account reports no allowance and may bill per use upstream. */
  readonly unknownBilling?: { readonly driver: string; readonly model: string };
};
type RoutingRequest = {
  readonly role?: OrchestratorMcpTaskRole | undefined;
  readonly taskType?: ForkTaskType | undefined;
  readonly escalationReason?: string | undefined;
  /** Task text the classifier reads when no task type is stated. */
  readonly task?: string | undefined;
  readonly target?: OrchestratorMcpTarget | undefined;
};

const usageSettings = "Settings → Usage → Limits";
const providerSettings = "Settings → Providers";
const poolSettings = "Settings → Threads → Model pools";
/** These drivers bill past their plan, so routing needs a verified allowance before using them. */
const subscriptionDriver = (driver: string) =>
  driver === "codex" || forkRoutingDriverKind(driver) === "claudeAgent";
// Other drivers may publish an empty or "unsupported" meter; that is no usage data, not a refusal.
const metered = (provider: ServerProvider) =>
  subscriptionDriver(provider.driver) ||
  (provider.usageLimits !== undefined &&
    provider.usageLimits.unavailable === undefined &&
    provider.usageLimits.windows.length > 0);

export type ForkTaskTypeClassifier = (input: {
  readonly role?: OrchestratorMcpTaskRole | undefined;
  readonly task?: string | undefined;
}) => ForkTaskType;

const roleTaskType: Partial<Record<OrchestratorMcpTaskRole, ForkTaskType>> = {
  implementation: "build",
  test: "build",
  research: "explore",
  review: "review",
  design: "plan",
};

/** Cheap default classifier: the stated role, else keywords, else build. */
const classifyForkTaskType: ForkTaskTypeClassifier = ({ role, task }) => {
  const fromRole = role === undefined ? undefined : roleTaskType[role];
  if (fromRole !== undefined) return fromRole;
  const text = task?.slice(0, 2_000).toLowerCase() ?? "";
  if (/\b(review|audit|critique)\b/.test(text)) return "review";
  if (/\b(typo|rename|bump|reword|one-line|trivial)\b/.test(text)) return "quick";
  if (/\b(plan|design|architect\w*|propos\w*|spec)\b/.test(text)) return "plan";
  if (/\b(investigate|research|explore|survey|find out|look into)\b/.test(text)) return "explore";
  return "build";
};

const stronger: Partial<Record<ForkTaskType, ForkTaskType>> = {
  quick: "build",
  explore: "build",
  build: "plan",
};
const poolLabel: Record<ForkTaskType, string> = {
  plan: "Plan",
  build: "Build",
  review: "Review",
  quick: "Quick",
  explore: "Explore",
};

function resolveTaskType(input: RoutingRequest, classify: ForkTaskTypeClassifier) {
  const requested = input.taskType ?? classify(input);
  const escalated = input.escalationReason === undefined ? undefined : stronger[requested];
  const taskType = escalated ?? requested;
  const basis = input.taskType === undefined ? "classified from the task" : "stated";
  const label = `${poolLabel[taskType]} pool`;
  if (input.escalationReason === undefined) return { taskType, basis: `${label} (${basis})` };
  return {
    taskType,
    basis:
      escalated === undefined
        ? `${label} (already the strongest pool; escalation reason: ${input.escalationReason})`
        : `${label}, escalated from ${poolLabel[requested]}: ${input.escalationReason}`,
  };
}

/** Mark standalone threads started by a coordinator so their own delegations remain scoped. */
export const forkRoutedThreadId = (id: ThreadId): ThreadId => ThreadId.make(`fork:work:${id}`);

export const isForkRoutingThreadId = (id: ThreadId): boolean =>
  isForkCoordinatorThreadId(id) || id.startsWith("fork:work:") || id.startsWith("fork:dream:");

export const isForkRoutingThread = (
  thread: Pick<OrchestrationV2ThreadProjection["thread"], "id" | "lineage">,
): boolean =>
  isForkRoutingThreadId(thread.id) ||
  (thread.lineage?.relationshipToParent === "subagent" &&
    isForkRoutingThreadId(thread.lineage.rootThreadId));

function routingWindow(provider: ServerProvider, window: ServerProviderUsageWindow) {
  const modelScope =
    forkRoutingDriverKind(provider.driver) === "claudeAgent"
      ? claudeUsageWindowModelScope(window)
      : undefined;
  return {
    label: window.label,
    remainingPercent: remainingPercent(window),
    resetsAt: window.resetsAt ?? null,
    ...(window.modelIds === undefined ? {} : { modelIds: window.modelIds }),
    ...(window.providerIds === undefined ? {} : { providerIds: window.providerIds }),
    ...(modelScope === undefined ? {} : { modelScope }),
  };
}

function applicableUsageWindows(provider: ServerProvider, model?: string) {
  const modelName = provider.models.find(({ slug }) => slug === model)?.name;
  return (provider.usageLimits?.windows ?? []).filter(
    (window) =>
      (model === undefined
        ? window.modelIds === undefined && window.providerIds === undefined
        : (window.modelIds === undefined || window.modelIds.includes(model)) &&
          (window.providerIds === undefined ||
            window.providerIds.includes(model.split("/")[0]!))) &&
      (forkRoutingDriverKind(provider.driver) !== "claudeAgent" ||
        windowLimitsModel(window, model ?? null) ||
        (modelName !== undefined && windowLimitsModel(window, modelName))),
  );
}

function accountRestriction(
  settings: ServerSettings,
  projectId: ProjectId,
  instanceId: ProviderInstanceId,
  driver: string | undefined,
) {
  const policy = settings.forkCoordinatorRouting;
  if (driver && isForkRoutingDriverExcluded(driver, policy?.excludedDrivers ?? [])) {
    return {
      state: "excluded",
      reason: "This provider is excluded from coordinator routing. Choose an allowed account.",
    } as const;
  }
  if (policy?.excludedInstances.includes(instanceId)) {
    return {
      state: "excluded",
      reason: "This account is excluded from coordinator routing. Choose an allowed account.",
    } as const;
  }
  if (driver && !resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)) {
    const projectDisabled =
      settings.projectSettingsOverrides[projectId]?.providerInstances?.[instanceId]?.enabled ===
      false;
    return {
      state: "unavailable",
      reason: projectDisabled
        ? "This account is disabled for this project. Enable it in project settings or choose another account."
        : `This account is disabled. Enable it in ${providerSettings} or choose another account.`,
    } as const;
  }
}

/** A positive snapshot stops authorizing launches once it ages out or a reported window resets. */
function forkRoutingEligibility(input: {
  readonly provider: ServerProvider;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId;
  readonly now: number;
  readonly model?: string;
  readonly allowMainCredits?: boolean;
}): RoutingEligibility {
  const { provider, settings, projectId, now, model } = input;
  const limits = provider.usageLimits;
  const checkedAt = limits?.checkedAt ?? null;
  const blocked = (
    state: Exclude<RoutingEligibility["state"], "available">,
    reason: string,
    refresh?: RoutingEligibility["refresh"],
  ): RoutingEligibility => ({ state, reason, checkedAt, refresh });
  const restriction = accountRestriction(settings, projectId, provider.instanceId, provider.driver);
  if (restriction) return { ...restriction, checkedAt };
  if (!isProviderAvailable(provider)) {
    return blocked(
      "unavailable",
      `The server could not load this provider instance. Check its configuration in ${providerSettings}, then retry.`,
      "provider",
    );
  }
  if (!provider.enabled || provider.status === "disabled") {
    return blocked(
      "unavailable",
      `The provider reports it is disabled. Check the account in ${providerSettings}, then retry.`,
    );
  }
  if (!provider.installed) {
    return blocked(
      "unavailable",
      `The server could not find this provider's CLI. Check its installation and binary path in ${providerSettings}, then retry.`,
      "provider",
    );
  }
  if (provider.auth.status === "unauthenticated") {
    return blocked(
      "unavailable",
      `This account is signed out. Sign in through ${providerSettings}, then retry.`,
      "provider",
    );
  }
  if (provider.status === "error") {
    return blocked(
      "unavailable",
      `The provider health check failed. Check the account in ${providerSettings}, then retry.`,
      "provider",
    );
  }
  const billing = forkPayPerTokenRoute(provider.auth);
  // Providers without a usage meter often cannot report sign-in either; a ready status is enough.
  if (provider.auth.status !== "authenticated" && (metered(provider) || billing !== undefined)) {
    return blocked(
      "unavailable",
      `The provider could not verify sign-in. Check the account in ${providerSettings}, then retry.`,
      "provider",
    );
  }
  const update = model && provider.updateRequiredModels?.find(({ slug }) => slug === model);
  if (update && !provider.models.some(({ slug }) => slug === model)) {
    return blocked(
      "unavailable",
      `This model requires provider version ${update.minVersion} or later. Update the CLI in ${providerSettings} or choose a listed model.`,
      "provider",
    );
  }
  if (provider.models.length === 0) {
    return blocked(
      "unavailable",
      `The provider reported no models. Refresh its model list in ${providerSettings}, then retry.`,
      "provider",
    );
  }
  if (model !== undefined && !provider.models.some(({ slug }) => slug === model)) {
    return blocked(
      "unavailable",
      `This model is missing from the account's model list. Refresh models in ${providerSettings} or choose a listed model.`,
      "provider",
    );
  }
  if (billing !== undefined)
    return { state: "available", checkedAt, headroom: "payPerToken", billing };
  // Without an allowance report, billing is unknown: the account may bill per use upstream.
  const unknownHeadroom: RoutingEligibility = {
    state: "available",
    checkedAt,
    headroom: "unknown",
    ...(model !== undefined && { unknownBilling: { driver: provider.driver, model } }),
  };
  // OpenCode and Pi relay many upstreams; only OpenCode Go models are billed by subscription.
  // Console spend limits on the rest cap per-use spend, so they are not allowance.
  const relayed =
    model !== undefined &&
    ["opencode", "pi"].includes(forkRoutingDriverKind(provider.driver)) &&
    !model.startsWith("opencode-go/");
  if (!metered(provider)) return unknownHeadroom;
  const applicable = applicableUsageWindows(provider, model);
  const windows =
    model === undefined
      ? applicable
      : modelUsageWindows(
          { ...provider, usageLimits: { checkedAt: checkedAt ?? "", windows: applicable } },
          model,
        );
  if (windows.length === 0 && !subscriptionDriver(provider.driver)) {
    return unknownHeadroom;
  }
  const hasPlanWindow = windows.some((window) =>
    provider.driver === "codex"
      ? window.id === "primary" || window.id === "secondary"
      : forkRoutingDriverKind(provider.driver) === "claudeAgent"
        ? window.id === "five_hour" || window.id === "seven_day"
        : true,
  );
  const hasFableMeter =
    forkRoutingDriverKind(provider.driver) !== "claudeAgent" ||
    model === undefined ||
    !/(?:^|-)fable(?:-|$)/i.test(model) ||
    windows.some(
      (window) => window.id.startsWith("seven_day_") || window.modelIds?.includes(model),
    );
  const usageCheck = checkedAt === null ? "" : ` Allowance was last checked at ${checkedAt}.`;
  if (limits?.unavailable?.reason === "unsupported") {
    return blocked(
      "unknown",
      `The provider could not verify its allowance for this configuration. Check its account and endpoint in ${providerSettings}.${usageCheck}`,
      "provider",
    );
  }
  if (
    limits === undefined ||
    limits.unavailable !== undefined ||
    checkedAt === null ||
    !hasPlanWindow ||
    !hasFableMeter
  ) {
    const missing = limits?.unavailable
      ? "The allowance check failed."
      : !hasFableMeter
        ? "The provider did not report this model's allowance."
        : "The provider did not report a shared allowance.";
    return blocked(
      "unknown",
      `${missing}${usageCheck} Open ${usageSettings}, refresh the allowance, and retry.`,
      "usage",
    );
  }
  const checkedAtMs = Date.parse(checkedAt);
  const freshFor = Math.max(
    10 * 60_000,
    2 * Duration.toMillis(settings.providerHealthRefreshInterval),
  );
  if (!Number.isFinite(checkedAtMs) || checkedAtMs > now || now - checkedAtMs > freshFor) {
    return blocked(
      "stale",
      `The last allowance report is out of date (${checkedAt}). Open ${usageSettings}, refresh the allowance, and retry.`,
      "usage",
    );
  }
  const exhausted = exhaustedUsageWindow(
    { ...provider, usageLimits: { ...limits, windows: applicable } },
    now,
    model ?? provider.models[0]?.slug,
  );
  if (exhausted !== undefined) {
    if (
      input.allowMainCredits &&
      provider.driver === "codex" &&
      limits.usageCreditsAvailable &&
      (exhausted.id === "primary" || exhausted.id === "secondary")
    ) {
      return {
        state: "available",
        checkedAt,
        headroom: "credits",
        limitingWindow: routingWindow(provider, exhausted),
      };
    }
    const reset = exhausted.resetsAt ? ` The reported reset is ${exhausted.resetsAt}.` : "";
    return {
      ...blocked(
        "exhausted",
        `The last report showed 0% left in ${exhausted.label} at ${checkedAt}.${reset} Retry when allowance is available in ${usageSettings}, or choose another eligible account.`,
        "usage",
      ),
      limitingWindow: routingWindow(provider, exhausted),
    };
  }
  // Seat-based Codex credit caps only apply after the included plan, so they do not reduce included headroom.
  const includedWindows =
    provider.driver === "codex" ? windows.filter((window) => window.id !== "individual") : windows;
  const reset = includedWindows.find(
    (window) => window.resetsAt !== undefined && Date.parse(window.resetsAt) <= now,
  );
  if (reset) {
    return blocked(
      "stale",
      `The reported ${reset.label} reset (${reset.resetsAt}) has passed. Current allowance is unverified. Open ${usageSettings}, refresh the allowance, and retry.`,
      "usage",
    );
  }
  const limiting = includedWindows.reduce((least, window) =>
    window.usedPercent > least.usedPercent ? window : least,
  );
  if (relayed) return unknownHeadroom;
  return {
    state: "available",
    checkedAt,
    headroom: "metered",
    limitingWindow: routingWindow(provider, limiting),
  };
}

/** Only cached, provider-reported details appear in the capabilities snapshot, even when excluded. */
export function forkRoutingUsageSnapshot(
  input: Parameters<typeof forkRoutingEligibility>[0],
): RoutingUsage {
  const { provider } = input;
  const { state, checkedAt, limitingWindow, headroom } = forkRoutingEligibility(input);
  return {
    state,
    checkedAt,
    ...(headroom && { headroom }),
    ...(limitingWindow && { limitingWindow }),
    planLabel: provider.auth.label ?? null,
    windows: (provider.usageLimits?.windows ?? []).map((window) => routingWindow(provider, window)),
  };
}

type ForkRoutingInput = RoutingRequest & {
  readonly allowMainCredits?: boolean;
  readonly refreshTimedOut?: boolean;
  /**
   * A later turn on an already chosen account, not a new pick: the pool that chose it, null when
   * the user chose it, or "unrecorded" when nothing says which.
   */
  readonly recheck?: { readonly taskType: ForkTaskType | null } | "unrecorded";
  readonly settings: ServerSettings;
  readonly projectId: ProjectId;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly defaultSelection?: ModelSelection | null;
  readonly fallbackSelection?: ModelSelection | null;
  readonly classify?: ForkTaskTypeClassifier;
};

function matchesRoutingTarget(provider: ServerProvider, target: OrchestratorMcpTarget | undefined) {
  return (
    (target?.providerInstanceId === undefined ||
      target.providerInstanceId === provider.instanceId) &&
    (target?.driverKind === undefined ||
      forkRoutingDriverKind(target.driverKind) === forkRoutingDriverKind(provider.driver))
  );
}

/** An explicit target is the user's choice: it skips the pool's list, floor and billing switch. */
function routingPlan(input: Omit<ForkRoutingInput, "now">) {
  const { target } = input;
  const automatic =
    target?.model === undefined &&
    target?.providerInstanceId === undefined &&
    target?.driverKind === undefined &&
    target?.options === undefined;
  const { taskType, basis } = resolveTaskType(input, input.classify ?? classifyForkTaskType);
  const pool = forkRoutingPool(input.settings.forkCoordinatorRouting?.pools, taskType);
  return { automatic, taskType, basis, pool };
}
type RoutingPlan = ReturnType<typeof routingPlan>;

function routingModels(
  input: Omit<ForkRoutingInput, "now">,
  plan: RoutingPlan,
  provider: ServerProvider,
) {
  return provider.models.filter((model) =>
    input.target?.model !== undefined
      ? model.slug === input.target.model
      : (!model.isCustom ||
          model.slug === input.defaultSelection?.model ||
          (plan.automatic &&
            forkRoutingPoolExactIndex(plan.pool, provider.driver, model.slug) >= 0)) &&
        (!plan.automatic || forkRoutingPoolIndex(plan.pool, provider.driver, model.slug) >= 0),
  );
}

function billingRefusal(pool: ForkRoutingPool, usage: RoutingEligibility) {
  if (pool.allowPayPerToken) return undefined;
  if (usage.headroom === "payPerToken") {
    return `This account uses ${usage.billing}, which bills per use. The ${poolLabel[pool.taskType]} pool does not allow pay-per-token accounts. Allow them in ${poolSettings} or choose a subscription.`;
  }
  const unknown = usage.unknownBilling;
  if (
    unknown &&
    forkRoutingPoolIndex(pool, unknown.driver, unknown.model, { anyProvider: false }) < 0
  ) {
    const kind = forkRoutingDriverKind(unknown.driver);
    const provider = PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make(kind)] ?? kind;
    return `${provider} reports no allowance for ${unknown.model}, so it may bill per use. List ${provider} by name in the ${poolLabel[pool.taskType]} pool or allow pay-per-token accounts in ${poolSettings}.`;
  }
}

/** Why an otherwise eligible model cannot take this pool's automatic work. */
function poolRefusal(pool: ForkRoutingPool, usage: RoutingEligibility) {
  const label = poolLabel[pool.taskType];
  const billing = billingRefusal(pool, usage);
  if (billing) return billing;
  const window = usage.limitingWindow;
  if (
    usage.headroom === "metered" &&
    window &&
    window.remainingPercent < pool.minRemainingPercent
  ) {
    return `${window.remainingPercent}% is left in ${window.label}, below the ${label} pool's ${pool.minRemainingPercent}% minimum. Lower the minimum in ${poolSettings}, wait for the reset, or choose another account.`;
  }
}

function routeRefusal(input: ForkRoutingInput, plan: RoutingPlan, usage: RoutingEligibility) {
  if (plan.automatic) return poolRefusal(plan.pool, usage);
  if (usage.headroom !== "payPerToken" && usage.unknownBilling === undefined) return undefined;
  // Without a record no pool can vouch for a per-use account, so only a rule every pool shares
  // applies. Unknown billing was allowed before routing saved its choices, so it still is.
  if (input.recheck === "unrecorded") {
    return usage.headroom !== "payPerToken" ||
      FORK_TASK_TYPES.every(
        (taskType) =>
          forkRoutingPool(input.settings.forkCoordinatorRouting?.pools, taskType).allowPayPerToken,
      )
      ? undefined
      : `This account now uses ${usage.billing}, which bills per use, and forkT has no record of which pool chose it. Sign it in to its subscription, choose a subscription account in the model picker, or allow pay-per-token accounts in every pool in ${poolSettings}.`;
  }
  if (input.recheck !== undefined) {
    const { taskType } = input.recheck;
    return taskType === null
      ? undefined
      : billingRefusal(
          forkRoutingPool(input.settings.forkCoordinatorRouting?.pools, taskType),
          usage,
        );
  }
  // A coordinator can name an account the user never chose, so billing needs the pool's consent.
  return billingRefusal(plan.pool, usage);
}

function configuredRoutingDriver(
  input: Pick<ForkRoutingInput, "settings">,
  id: ProviderInstanceId,
) {
  // Built-in instances are named after their driver.
  return input.settings.providerInstances[id]?.driver ?? id;
}

function describeRefusal(input: ForkRoutingInput, plan: RoutingPlan) {
  const { providers, target, settings } = input;
  const preferred = input.defaultSelection?.instanceId;
  const accounts = providers
    .filter(
      (provider) =>
        matchesRoutingTarget(provider, target) &&
        (!plan.automatic || routingModels(input, plan, provider).length > 0),
    )
    .toSorted((a, b) => Number(b.instanceId === preferred) - Number(a.instanceId === preferred));
  const reasons = accounts.slice(0, 3).map((provider) => {
    const models = routingModels(input, plan, provider);
    const model =
      target?.model ??
      models.find(
        ({ slug }) =>
          provider.instanceId === input.defaultSelection?.instanceId &&
          slug === input.defaultSelection.model,
      )?.slug ??
      models[0]?.slug;
    const usage = forkRoutingEligibility({
      ...input,
      provider,
      ...(model !== undefined && { model }),
    });
    const name =
      provider.displayName && provider.displayName !== provider.instanceId
        ? `${provider.displayName} (${provider.instanceId})`
        : provider.instanceId;
    const reason =
      usage.reason ??
      routeRefusal(input, plan, usage) ??
      "Only custom models were reported. Select a specific model and retry.";
    const lastCheck =
      usage.refresh === "provider"
        ? ` The provider was last checked at ${provider.checkedAt}.`
        : "";
    return `${name}${model === undefined ? "" : " / " + model}\n${reason}${lastCheck}`;
  });
  const poolPrefix = plan.automatic ? `${plan.basis}: no eligible model.\n\n` : "";
  if (reasons.length > 0) return poolPrefix + reasons.join("\n\n");
  if (plan.automatic) {
    const listed = plan.pool.models.map(({ driver, model }) => `${driver}:${model}`).join(", ");
    return `${poolPrefix}No connected account offers a model this pool lists${listed ? ` (${listed})` : ""}. Add models in ${poolSettings} or connect a listed provider in ${providerSettings}.`;
  }
  const instance = target?.providerInstanceId;
  const label = [instance, target?.driverKind, target?.model].filter(Boolean).join(" / ");
  const prefix = label ? `${label}\n` : "";
  if (instance) {
    const driver = configuredRoutingDriver(input, instance);
    const restriction = accountRestriction(settings, input.projectId, instance, driver);
    if (restriction) return prefix + restriction.reason;
    if (
      target?.driverKind &&
      forkRoutingDriverKind(driver) !== forkRoutingDriverKind(target.driverKind)
    ) {
      return `${prefix}This account uses the ${driver} provider. Choose a matching account.`;
    }
    return `${prefix}The server has no matching provider available for this account. Check the account in ${providerSettings}, then retry.`;
  }
  if (
    target?.driverKind &&
    isForkRoutingDriverExcluded(
      target.driverKind,
      settings.forkCoordinatorRouting?.excludedDrivers ?? [],
    )
  ) {
    return `${prefix}This provider is excluded from coordinator routing. Choose an allowed account.`;
  }
  return `${prefix}The server has no matching provider. Check ${providerSettings}, then retry.`;
}

const headroomRank: Record<Headroom, number> = {
  metered: 0,
  unknown: 1,
  credits: 2,
  payPerToken: 3,
};

/**
 * Automatic picks stay inside the task type's pool: known headroom above its floor first, then
 * unknown headroom, then pay-per-token when allowed. Within a class the configured fallback,
 * the pool's order, the most usage left, and then the current model decide.
 */
export function recommendForkRoute(
  input: ForkRoutingInput,
): NonNullable<OrchestratorMcpCapabilitiesResult["routing"]> {
  const { providers, defaultSelection, fallbackSelection } = input;
  const plan = routingPlan(input);
  const { automatic, pool } = plan;
  const fallback =
    defaultSelection && fallbackSelection && automatic
      ? resolveNewThreadModelSelection({ ...input, defaultSelection, fallbackSelection }).fallback
      : null;
  const candidates = providers.flatMap((provider) => {
    if (!matchesRoutingTarget(provider, input.target)) return [];
    return routingModels(input, plan, provider).flatMap((model, index) => {
      const usage = forkRoutingEligibility({ ...input, provider, model: model.slug });
      if (usage.state !== "available" || usage.headroom === undefined) return [];
      if (routeRefusal(input, plan, usage) !== undefined) return [];
      const selection: ModelSelection = { instanceId: provider.instanceId, model: model.slug };
      const matches = (configured: ModelSelection | null | undefined) =>
        configured?.instanceId === selection.instanceId && configured.model === selection.model;
      const entry = forkRoutingPoolIndex(pool, provider.driver, model.slug);
      if (automatic && entry < 0) return [];
      return [
        {
          selection: matches(defaultSelection)
            ? defaultSelection!
            : fallback !== null && matches(fallbackSelection)
              ? fallbackSelection!
              : selection,
          usage,
          headroom: usage.headroom,
          remaining: usage.limitingWindow?.remainingPercent ?? -1,
          entry: entry < 0 ? Number.POSITIVE_INFINITY : entry,
          configuredFallback: fallback !== null && matches(fallbackSelection),
          preferred: matches(defaultSelection),
          index,
        },
      ];
    });
  });
  candidates.sort(
    (a, b) =>
      headroomRank[a.headroom] - headroomRank[b.headroom] ||
      Number(b.configuredFallback) - Number(a.configuredFallback) ||
      a.entry - b.entry ||
      b.remaining - a.remaining ||
      Number(b.preferred) - Number(a.preferred) ||
      a.index - b.index,
  );
  const best = candidates[0];
  if (best === undefined) {
    return {
      selection: null,
      reason:
        (input.refreshTimedOut ? "The provider refresh timed out. " : "") +
        describeRefusal(input, plan),
      taskType: plan.taskType,
    };
  }
  const basis = !automatic
    ? "Requested target"
    : best.configuredFallback
      ? `${plan.basis}, configured fallback`
      : plan.basis;
  const headroom =
    best.headroom === "metered"
      ? `${best.remaining}% left in the tightest reported window.`
      : best.headroom === "credits"
        ? "Included allowance exhausted. Codex reports available usage credits."
        : best.headroom === "payPerToken"
          ? `Pay-per-token account (${best.usage.billing}).`
          : "This provider reports no usage, so its headroom is unknown.";
  return {
    selection: best.selection,
    taskType: plan.taskType,
    ...(best.usage.limitingWindow && { limitingWindow: best.usage.limitingWindow }),
    reason: `${basis}. ${headroom}`,
  };
}

type RoutingRefresh = {
  readonly instanceId: ProviderInstanceId;
  readonly refresh: "provider" | "usage";
};

function routingRefreshes(input: Omit<ForkRoutingInput, "now">, now: number) {
  const plan = routingPlan(input);
  const requests: Array<RoutingRefresh> = input.providers.flatMap((provider) => {
    if (!matchesRoutingTarget(provider, input.target)) return [];
    const scoped = { ...input, now };
    const models = routingModels(scoped, plan, provider);
    // An empty catalog may be a provider still starting, which the refresh below fills in.
    if (plan.automatic && models.length === 0 && provider.models.length > 0) return [];
    const check = (model?: string) =>
      forkRoutingEligibility({
        ...scoped,
        provider,
        ...(model !== undefined && { model }),
      });
    const checks = models.length
      ? models.map(({ slug }) => check(slug))
      : [check(input.target?.model)];
    if (checks.some(({ state }) => state === "available")) return [];
    const refresh = checks.find((result) => result.refresh)?.refresh;
    return refresh ? [{ instanceId: provider.instanceId, refresh }] : [];
  });
  const id = input.target?.providerInstanceId;
  if (id && !input.providers.some((provider) => provider.instanceId === id)) {
    const driver = configuredRoutingDriver(input, id);
    if (
      !accountRestriction(input.settings, input.projectId, id, driver) &&
      (input.target?.driverKind === undefined ||
        forkRoutingDriverKind(input.target.driverKind) === forkRoutingDriverKind(driver))
    ) {
      requests.push({ instanceId: id, refresh: "provider" });
    }
  }
  return requests;
}

/**
 * Refresh only candidates whose cached data cannot authorize a launch.
 * A usage refresh can return the startup placeholder (CLI "not installed") while the first
 * provider check is still running, so a candidate that then asks for a provider check gets one.
 */
export const refreshForkRoutingProviders = Effect.fn("ForkCoordinatorRouting.refreshProviders")(
  function* (
    registry: ProviderRegistry.ProviderRegistry["Service"],
    input: Omit<ForkRoutingInput, "now">,
  ) {
    const tried = new Set<string>();
    const refreshRound = Effect.fn("ForkCoordinatorRouting.refreshRound")(function* (
      providers: ReadonlyArray<ServerProvider>,
    ) {
      const requests = routingRefreshes(
        { ...input, providers },
        yield* Clock.currentTimeMillis,
      ).filter(({ instanceId, refresh }) => !tried.has(`${refresh}:${instanceId}`));
      for (const { instanceId, refresh } of requests) tried.add(`${refresh}:${instanceId}`);
      return yield* Effect.forEach(
        requests,
        ({ instanceId, refresh }) =>
          refresh === "provider"
            ? registry.refreshInstance(instanceId).pipe(Effect.asVoid)
            : registry.refreshUsageLimits(instanceId),
        { concurrency: 3, discard: true },
      );
    });
    if (routingRefreshes(input, yield* Clock.currentTimeMillis).length === 0)
      return { providers: input.providers, refreshTimedOut: false };
    const refreshed = yield* Effect.gen(function* () {
      yield* refreshRound(input.providers);
      yield* refreshRound(yield* registry.getProviders);
    }).pipe(Effect.timeoutOption("20 seconds"));
    return { providers: yield* registry.getProviders, refreshTimedOut: Option.isNone(refreshed) };
  },
);

/** Check the exact pinned model again before a queued run may reach a provider. */
export const verifyForkDispatch = Effect.fn("ForkCoordinatorRouting.verifyDispatch")(function* (
  registry: ProviderRegistry.ProviderRegistry["Service"],
  settings: ServerSettings,
  projectId: ProjectId,
  selection: ModelSelection,
  /**
   * A thread routing put on an account keeps that pool's billing switch, whatever model it uses.
   * The user's own choice covers only the account they named.
   */
  routed:
    | { readonly instanceId: ProviderInstanceId; readonly taskType: ForkTaskType | null }
    | undefined,
  allowMainCredits = false,
) {
  const input = {
    allowMainCredits,
    settings,
    projectId,
    providers: yield* registry.getProviders,
    defaultSelection: selection,
    target: { providerInstanceId: selection.instanceId, model: selection.model },
  };
  return recommendForkRoute({
    ...input,
    recheck:
      routed === undefined ||
      (routed.taskType === null && routed.instanceId !== selection.instanceId)
        ? ("unrecorded" as const)
        : { taskType: routed.taskType },
    ...(yield* refreshForkRoutingProviders(registry, input)),
    now: yield* Clock.currentTimeMillis,
  });
});
