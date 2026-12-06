import * as Schema from "effect/Schema";
import { CommandId, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

export const ForkCoordinatorOpenInput = Schema.Struct({
  /** The main coordinator (`global`) needs none: it lives in the scratch workspace. */
  projectId: Schema.optional(ProjectId),
  global: Schema.Boolean,
  modelSelection: Schema.optional(ModelSelection),
  /** Sent to the coordinator as a user turn once it is open. */
  message: Schema.optional(
    Schema.Struct({
      commandId: CommandId,
      text: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
    }),
  ),
});
export type ForkCoordinatorOpenInput = typeof ForkCoordinatorOpenInput.Type;

/** The main coordinator's thread is `fork:global:<generation>`; see ForkCoordinatorStore. */
export const isForkMainCoordinatorThreadId = (threadId: string) =>
  threadId.startsWith("fork:global:");

/** A project coordinator's thread is `fork:project:<projectId>:<generation>`. */
export const forkCoordinatorProjectId = (threadId: string): string | null => {
  const match = /^fork:project:(.+):\d+$/.exec(threadId);
  return match ? match[1]! : null;
};

/** The coordinator owns its descendants through their persisted root thread id. */
export const isForkCoordinatorThreadId = (threadId: string): boolean =>
  isForkMainCoordinatorThreadId(threadId) || forkCoordinatorProjectId(threadId) !== null;

/** Coordinator identity takes precedence over a legacy ordinary pin. */
export function forkSidebarThreadRole(thread: { id: string; pinnedAt?: string | null }) {
  if (isForkCoordinatorThreadId(thread.id)) return "coordinator";
  return thread.pinnedAt == null ? "thread" : "pinned";
}

/** Fork routing accepts saved Claude exclusions from before the driver was identified as claudeAgent. */
export const forkRoutingDriverKind = (driver: string): string =>
  driver === "claude" ? "claudeAgent" : driver;

export const isForkRoutingDriverExcluded = (
  driver: string,
  excludedDrivers: readonly string[],
): boolean =>
  excludedDrivers.some(
    (excluded) => forkRoutingDriverKind(excluded) === forkRoutingDriverKind(driver),
  );

/** The kind of work a routed task does. Each has its own model pool. */
export const ForkTaskType = Schema.Literals(["plan", "build", "review", "quick", "explore"]);
export type ForkTaskType = typeof ForkTaskType.Type;
export const FORK_TASK_TYPES = ForkTaskType.literals;

/** A pool entry's `driver` that matches the model on every connected provider. */
export const FORK_ANY_PROVIDER = "*";

/** A model a pool allows. `model` is an exact id or a pattern where `*` matches any text. */
export const ForkRoutingPoolModel = Schema.Struct({
  driver: Schema.Union([ProviderDriverKind, Schema.Literal(FORK_ANY_PROVIDER)]),
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
});
export type ForkRoutingPoolModel = typeof ForkRoutingPoolModel.Type;

export const ForkRoutingPool = Schema.Struct({
  taskType: ForkTaskType,
  /** Ordered and exhaustive: automatic routing picks only models listed here. */
  models: Schema.Array(ForkRoutingPoolModel).check(Schema.isMaxLength(50)),
  /** Automatic routing skips a metered account with less than this share left. */
  minRemainingPercent: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  /** Off keeps API-key, Bedrock and custom-endpoint accounts out of this pool. */
  allowPayPerToken: Schema.Boolean,
});
export type ForkRoutingPool = typeof ForkRoutingPool.Type;

const anyProvider = (model: string): ForkRoutingPoolModel => ({
  driver: FORK_ANY_PROVIDER,
  model,
});
// Ordered by independent coding benchmarks from November 2026 (Vals.ai Terminal-Bench 4.0 and
// Vals Index, Artificial Analysis, Qodo's review study), then by price and speed. Entries match
// on any provider that reports its allowance or billing; ones that match no such model are
// skipped.
const fallback = [anyProvider("*claude*"), anyProvider("*gpt-6*"), anyProvider("*gemini-4*")];
const cheap = [
  anyProvider("*claude-haiku-5-5*"),
  anyProvider("*gemini-4*hydrogen*"),
  anyProvider("*deepseek-v4*flash*"),
];

export const DEFAULT_FORK_ROUTING_POOLS: readonly ForkRoutingPool[] = [
  {
    taskType: "plan",
    models: [
      anyProvider("*claude-fable-5-2*"),
      anyProvider("*claude-opus-5-5*"),
      anyProvider("*gpt-6*astra*"),
      anyProvider("*gemini-4*neon*"),
      ...fallback,
    ],
    minRemainingPercent: 10,
    allowPayPerToken: false,
  },
  {
    taskType: "build",
    models: [
      anyProvider("*claude-sonnet-5-5*"),
      anyProvider("*claude-opus-5-5*"),
      anyProvider("*gpt-6*sol*"),
      anyProvider("*gemini-4*neon*"),
      ...fallback,
    ],
    minRemainingPercent: 20,
    allowPayPerToken: false,
  },
  {
    taskType: "review",
    models: [
      anyProvider("*claude-opus-5-5*"),
      anyProvider("*claude-sonnet-5-5*"),
      anyProvider("*claude-fable-5*"),
      anyProvider("*glm-5-3*"),
      anyProvider("*gpt-6*astra*"),
      anyProvider("*gpt-6*sol*"),
      ...fallback,
    ],
    minRemainingPercent: 10,
    allowPayPerToken: false,
  },
  {
    taskType: "quick",
    models: [
      ...cheap,
      anyProvider("*minimax-m4*"),
      anyProvider("*gpt-6*terra*"),
      anyProvider("*claude-sonnet-5-5*"),
      anyProvider("*gpt-6*sol*"),
    ],
    minRemainingPercent: 40,
    allowPayPerToken: false,
  },
  {
    taskType: "explore",
    models: [...cheap, anyProvider("*claude-sonnet-5-5*"), anyProvider("*gpt-6*sol*")],
    minRemainingPercent: 20,
    allowPayPerToken: false,
  },
];

export const forkRoutingPool = (
  pools: readonly ForkRoutingPool[] | undefined,
  taskType: ForkTaskType,
): ForkRoutingPool =>
  pools?.find((pool) => pool.taskType === taskType) ??
  DEFAULT_FORK_ROUTING_POOLS.find((pool) => pool.taskType === taskType)!;

const poolDriverMatches = (entry: ForkRoutingPoolModel, driver: string) =>
  entry.driver === FORK_ANY_PROVIDER ||
  forkRoutingDriverKind(entry.driver) === forkRoutingDriverKind(driver);

const separators = (name: string) => name.replaceAll(".", "-");
const patternCache = new Map<string, RegExp>();
/** Index of the first pool entry that allows this model, or -1. */
export function forkRoutingPoolIndex(
  pool: Pick<ForkRoutingPool, "models">,
  driver: string,
  model: string,
  options: { readonly anyProvider?: boolean } = {},
): number {
  return pool.models.findIndex((entry) => {
    if (options.anyProvider === false && entry.driver === FORK_ANY_PROVIDER) return false;
    if (!poolDriverMatches(entry, driver)) return false;
    if (!entry.model.includes("*")) return entry.model === model;
    let pattern = patternCache.get(entry.model);
    if (pattern === undefined) {
      // Patterns treat "." and "-" alike, so `claude-opus-5-5` also matches Kiro's `claude-opus-5.5`.
      const source = separators(entry.model)
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*");
      pattern = new RegExp(`^${source}$`, "i");
      patternCache.set(entry.model, pattern);
    }
    return pattern.test(separators(model));
  });
}

/** Index of the entry that names this exact model, not a `*` pattern; -1 when none does. */
export function forkRoutingPoolExactIndex(
  pool: Pick<ForkRoutingPool, "models">,
  driver: string,
  model: string,
): number {
  return pool.models.findIndex(
    (entry) => entry.model === model && poolDriverMatches(entry, driver),
  );
}

// Providers spell the same auth kind differently ("apiKey", "api-key", "api_key").
const payPerTokenAuth: ReadonlyMap<string, string> = new Map([
  ["apikey", "an API key"],
  ["agentplatform", "Google Cloud Agent Platform"],
  ["bedrock", "Amazon Bedrock"],
  ["externalprovider", "an external API provider"],
  ["customendpoint", "a custom endpoint"],
]);

/** How a pay-per-token account bills, such as "an API key"; undefined for a subscription. */
export function forkPayPerTokenRoute(auth: {
  readonly type?: string | undefined;
  readonly endpoint?: string | undefined;
}): string | undefined {
  if (auth.endpoint !== undefined) return "a custom endpoint";
  const type = (auth.type ?? "").toLowerCase().replace(/[^a-z]/g, "");
  // Covers provider-specific keys such as Antigravity's "gemini-api-key".
  return payPerTokenAuth.get(type) ?? (type.includes("apikey") ? "an API key" : undefined);
}

export const ForkRoutingWindow = Schema.Struct({
  label: Schema.String,
  remainingPercent: Schema.Number,
  resetsAt: Schema.NullOr(Schema.String),
  modelIds: Schema.optionalKey(Schema.Array(Schema.String)),
  providerIds: Schema.optionalKey(Schema.Array(Schema.String)),
  modelScope: Schema.optionalKey(Schema.String),
});

export const ForkRoutingRecommendation = Schema.Struct({
  selection: Schema.NullOr(ModelSelection),
  reason: Schema.String,
  /** The pool automatic routing used; absent for an explicit target. */
  taskType: Schema.optionalKey(ForkTaskType),
  limitingWindow: Schema.optionalKey(ForkRoutingWindow),
});

export const ForkCoordinator = Schema.Struct({
  projectId: ProjectId,
  global: Schema.Boolean,
  threadId: ThreadId,
  routing: Schema.optionalKey(ForkRoutingRecommendation),
});
export type ForkCoordinator = typeof ForkCoordinator.Type;

export const ForkDreamInput = Schema.Struct({ projectId: ProjectId, commandId: CommandId });
export type ForkDreamInput = typeof ForkDreamInput.Type;

export const ForkDream = Schema.Struct({
  threadId: ThreadId,
  reused: Schema.Boolean,
  sourceCount: Schema.Number,
});
export type ForkDream = typeof ForkDream.Type;

export class ForkCoordinatorError extends Schema.TaggedError<ForkCoordinatorError>()(
  "ForkCoordinatorError",
  {
    message: Schema.String,
  },
) {}
