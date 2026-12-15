import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2PlanArtifact,
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import { TOOL_BUFFER_BYTES, takeToolCall, toolCallBytes, toolPreview } from "./forkToolPreview.ts";
import * as ForkTurnMessages from "./ForkTurnMessages.ts";
import { privateForkTraces } from "./forkAgentMetadata.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";

/**
 * T3 fork: agent work as Sentry `gen_ai` spans, built from committed orchestration events so every
 * provider is traced the same way. A run continues the trace of the request that sent its message.
 */

const MAX_REMEMBERED = 2_000;
// A safety bound only: traced ids otherwise expire by age, after the stale window.
const MAX_TRACED = 200_000;
const MAX_OPEN_RUNS = 500;
const MAX_INPUT_CHARS = 2_000;
// A terminal update this long after the record finished is a re-save of an old record.
const STALE_UPDATE_MS = 10 * 60_000;

// The request span that committed each user message, so its run can continue that trace.
const origins = new Map<string, Tracer.AnySpan>();
// Off unless fork Sentry runs, so other builds keep nothing per command.
let recording = false;
export const startRecordingOrigins = () => {
  recording = true;
};

const remember = <K, V>(map: Map<K, V>, key: K, value: V, limit = MAX_REMEMBERED) => {
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
};

const isStale = (completedAt: DateTime.Utc, occurredAt: DateTime.Utc) =>
  DateTime.toEpochMillis(occurredAt) - DateTime.toEpochMillis(completedAt) > STALE_UPDATE_MS;

// The outermost span of this process: a request root is always kept, a short commit span is not.
const outermostLocalSpan = (span: Tracer.AnySpan): Tracer.AnySpan => {
  let current = span;
  while (current._tag === "Span" && Option.isSome(current.parent)) {
    const parent = current.parent.value;
    if (parent._tag !== "Span") break;
    current = parent;
  }
  return current;
};

// Runs inside every command commit, whose own span already covers it.
export const recordOrigins = Effect.fnUntraced(function* (
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  if (!recording) return;
  const messageIds = events.flatMap((event) =>
    event.type === "message.updated" && event.payload.role === "user" ? [event.payload.id] : [],
  );
  if (messageIds.length === 0) return;
  const span = yield* Effect.option(Effect.currentParentSpan);
  if (Option.isNone(span)) return;
  const origin = outermostLocalSpan(span.value);
  for (const id of messageIds) remember(origins, id, origin);
});

const nanos = (time: DateTime.Utc) => BigInt(DateTime.toEpochMillis(time)) * 1_000_000n;

const PROVIDER_NAMES: Record<string, string> = {
  claudeAgent: "anthropic",
  codex: "openai",
  grok: "xai",
  cursor: "cursor",
  opencode: "opencode",
};

const providerName = (instanceId: string) =>
  PROVIDER_NAMES[instanceId] ?? PROVIDER_NAMES[instanceId.split(/[:-]/)[0] ?? ""] ?? instanceId;

const clip = (value: unknown) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text === undefined
    ? undefined
    : text.length > MAX_INPUT_CHARS
      ? `${text.slice(0, MAX_INPUT_CHARS)}…`
      : text;
};

const encodeMessages = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

const TERMINAL_RUN = new Set(["completed", "interrupted", "failed", "cancelled", "rolled_back"]);
const TERMINAL_ITEM = new Set(["completed", "failed", "cancelled", "interrupted"]);

const toolName = (item: OrchestrationV2TurnItem): string | undefined => {
  switch (item.type) {
    case "command_execution":
      return "command";
    case "file_change":
      return "file_change";
    case "dynamic_tool":
      return item.toolName ?? "tool";
    case "web_search":
      return "web_search";
    case "file_search":
      return "file_search";
    case "subagent":
      return item.origin === "provider_native" ? undefined : "subagent";
    default:
      return undefined;
  }
};

const toolResultBytes = (item: OrchestrationV2TurnItem) => {
  // Search items only carry display snippets, which can already be truncated.
  const output =
    "output" in item ? item.output : item.type === "subagent" ? item.result : undefined;
  if (output == null) return undefined;
  return Buffer.byteLength(typeof output === "string" ? output : JSON.stringify(output));
};

type TurnEvent = Extract<OrchestrationV2DomainEvent, { type: "provider-turn.updated" }>;

interface OpenRun {
  readonly instanceId: string;
  readonly threadId: string;
  readonly requestedAt: DateTime.Utc;
  pendingTools?: Array<{
    name: string;
    startedAt: DateTime.Utc;
    completedAt: DateTime.Utc;
    failed: boolean;
    attributes: Record<string, unknown>;
    call: NonNullable<ReturnType<typeof toolPreview>>;
    bytes: number;
  }>;
  pendingTurn?: TurnEvent;
  span?: Tracer.Span;
  setup?: Tracer.Span;
  readonly origin: Tracer.AnySpan | undefined;
  readonly startedAt: bigint;
  readonly parentId: string | undefined;
  readonly model: string;
  readonly attributes: Record<string, unknown>;
}

export const make = Effect.fnUntraced(function* (
  environmentId: string,
  readTurnMessages?: Effect.Success<ReturnType<typeof ForkTurnMessages.make>>,
  canShareTools?: Effect.Success<ReturnType<typeof ForkTurnMessages.makeToolConsent>>,
  toolConfig?: ServerConfig.ServerConfig["Service"]["forkSentry"],
) {
  const environmentRef = hashTelemetryId(environmentId);
  // Fork-owned thread IDs such as fork:global:1 repeat on fresh installations.
  const conversationAttributes = (threadId: string) => ({
    "gen_ai.conversation.id": threadId.startsWith("fork:")
      ? hashTelemetryId(JSON.stringify([environmentId, threadId]))
      : threadId,
    ...(threadId.startsWith("fork:dream:") ? {} : { "t3.thread.id": threadId }),
    "t3.environment.ref": environmentRef,
  });
  const tracer = yield* Effect.tracer;
  const privateMetadata = yield* privateForkTraces;
  const drivers = new Map<string, string>();
  const runs = new Map<string, OpenRun>();
  // Promotion and requeue can move a user message and rewrite its creation date.
  // Remember only its earliest observed timestamp, never its text.
  const inputCreatedAt = new Map<string, string>();
  // The spawn transfer is committed before the child reaches its provider.
  const spawnParents = new Map<string, string>();
  // Finished runs, so tools and subagents that end after their run still join it.
  const finished = new Map<string, OpenRun>();
  // Traced ids by event time, kept for as long as an update to them still counts as fresh.
  const traced = new Map<string, number>();
  let now = 0;
  const markTraced = (key: string) => {
    remember(traced, key, now, MAX_TRACED);
    for (const [oldKey, at] of traced) {
      if (at >= now - 2 * STALE_UPDATE_MS) break;
      traced.delete(oldKey);
    }
  };

  const start = (
    name: string,
    parent: Tracer.AnySpan | undefined,
    startTime: bigint,
    attributes: Record<string, unknown>,
  ) => {
    const span = tracer.span({
      name,
      parent: parent === undefined ? Option.none() : Option.some(parent),
      annotations: Context.empty(),
      links: [],
      startTime,
      kind: attributes["sentry.op"] === "gen_ai.chat" ? "client" : "internal",
      root: parent === undefined,
      sampled: true,
    });
    for (const [key, value] of Object.entries(attributes)) {
      if (value !== undefined) span.attribute(key, value);
    }
    return span;
  };

  // A launch can fail before reaching a provider. Wait for that distinction before naming the span.
  const startRun = (run: OpenRun, agent: boolean) => {
    const span = start(
      agent ? `invoke_agent ${run.instanceId}` : "fork.run",
      run.setup ?? run.origin,
      run.startedAt,
      {
        ...run.attributes,
        "sentry.op": agent ? "gen_ai.invoke_agent" : "fork.run",
        ...(agent && { "gen_ai.operation.name": "invoke_agent" }),
      },
    );
    if (privateMetadata && run.parentId && !run.setup) {
      const parent = runs.get(run.parentId) ?? finished.get(run.parentId);
      if (parent?.span)
        span.addLinks([{ span: parent.span, attributes: { "fork.link": "subagent_spawn" } }]);
    }
    return span;
  };

  const failureTypes = new Map([
    ["gen_ai.chat", "provider_error"],
    ["gen_ai.execute_tool", "tool_error"],
    ["gen_ai.invoke_agent", "run_failed"],
  ]);
  const complete = (
    name: string,
    runId: string | null | undefined,
    startedAt: DateTime.Utc,
    completedAt: DateTime.Utc,
    failed: boolean,
    attributes: Record<string, unknown>,
  ) => {
    const run = runId == null ? undefined : (runs.get(runId) ?? finished.get(runId));
    const parent = run && (run.span ?? (run.setup ??= startRun(run, false)));
    const span = start(name, parent, nanos(startedAt), {
      ...run?.attributes,
      ...attributes,
    });
    if (failed)
      span.attribute(
        "error.type",
        failureTypes.get(String(attributes["sentry.op"])) ?? "operation_failed",
      );
    span.end(nanos(completedAt), failed ? Exit.fail(name) : Exit.void);
  };

  let pendingToolCount = 0;
  let pendingBytes = 0;
  const flushTools = Effect.fnUntraced(function* (id: string, run: OpenRun, settled = true) {
    if (!run.pendingTools || !canShareTools) return;
    const tools = run.pendingTools;
    delete run.pendingTools;
    pendingToolCount -= tools.length;
    const allowed =
      settled && (yield* canShareTools(run.threadId, id, DateTime.formatIso(run.requestedAt)));
    for (const { name, startedAt, completedAt, failed, attributes, call, bytes } of tools) {
      pendingBytes -= bytes;
      if (allowed) {
        attributes["gen_ai.tool.call.arguments"] = call.input;
        attributes["gen_ai.tool.call.result"] = call.output;
        if (toolConfig?.desktopTools === "full" && call.output !== undefined) {
          attributes["gen_ai.tool.call.result.size"] = Buffer.byteLength(call.output);
        }
      }
      complete(name, id, startedAt, completedAt, failed, attributes);
    }
  });

  const endRun = Effect.fnUntraced(function* (
    id: string,
    open: OpenRun,
    status: string,
    endTime: bigint,
  ) {
    if (open.pendingTools) yield* flushTools(id, open, status !== "untracked");
    if (open.pendingTurn) yield* flushTurn(open);
    runs.delete(id);
    remember(finished, id, open);
    const span = open.span ?? open.setup ?? startRun(open, false);
    open.span = span;
    span.attribute("t3.run.status", status);
    if (status === "failed") span.attribute("error.type", "run_failed");
    span.end(endTime, status === "failed" ? Exit.fail(status) : Exit.void);
    if (open.setup && open.setup !== span) open.setup.end(endTime, Exit.void);
  });

  const onRun = Effect.fnUntraced(function* (run: OrchestrationV2Run, occurredAt: DateTime.Utc) {
    if (readTurnMessages && run.status === "cancelled" && run.startedAt === null) {
      const requestedAt = DateTime.formatIso(run.requestedAt);
      if ((inputCreatedAt.get(run.userMessageId) ?? requestedAt) >= requestedAt) {
        remember(inputCreatedAt, run.userMessageId, requestedAt, MAX_TRACED);
      }
    }
    const open = runs.get(run.id);
    const stale = run.completedAt !== null && isStale(run.completedAt, occurredAt);
    const startedAt = run.startedAt ?? (run.status === "failed" ? run.completedAt : null);
    if (open === undefined && startedAt !== null && !stale && !traced.has(`run:${run.id}`)) {
      markTraced(`run:${run.id}`);
      const model = run.modelSelection.model;
      const driver = drivers.get(run.providerInstanceId);
      const parentId = spawnParents.get(run.id);
      spawnParents.delete(run.id);
      const shared = {
        ...(privateMetadata && {
          "fork.run.ref": hashTelemetryId(run.id),
          "fork.thread.ref": hashTelemetryId(run.threadId),
          "fork.provider.driver": driver,
          ...(parentId && { "fork.parent.run_ref": hashTelemetryId(parentId) }),
        }),
        "gen_ai.provider.name": providerName(driver ?? run.providerInstanceId),
        "gen_ai.request.model": model,
        ...conversationAttributes(run.threadId),
        "t3.run.id": run.id,
      };
      runs.set(run.id, {
        threadId: run.threadId,
        requestedAt: run.requestedAt,
        startedAt: nanos(startedAt),
        origin: origins.get(run.userMessageId),
        parentId,
        model,
        instanceId: run.providerInstanceId,
        attributes: { ...shared, "t3.delegated_task.id": run.delegatedTaskId ?? undefined },
      });
      origins.delete(run.userMessageId);
      if (runs.size > MAX_OPEN_RUNS) {
        const [oldestId, oldest] = runs.entries().next().value!;
        yield* endRun(oldestId, oldest, "untracked", nanos(occurredAt));
      }
    }
    const current = runs.get(run.id);
    if (current !== undefined && TERMINAL_RUN.has(run.status)) {
      yield* endRun(run.id, current, run.status, nanos(run.completedAt ?? occurredAt));
    }
  });

  const emitTurn = Effect.fnUntraced(function* (event: TurnEvent) {
    const { payload: turn, runId } = event;
    if (turn.startedAt === null || turn.completedAt === null) return;
    const usage = turn.turnTokenUsage;
    const context = turn.tokenUsage;
    if (usage?.localCommand) return;
    const run = runId == null ? undefined : (runs.get(runId) ?? finished.get(runId));
    const responseModel = turn.model ?? (usage?.models?.length === 1 ? usage.models[0] : undefined);
    const requestedModel = run?.model ?? responseModel;
    const rows = readTurnMessages ? yield* readTurnMessages(event) : [];
    type Message = {
      role: string;
      parts: Array<{ type: "text"; content: string }>;
      ordinal: number;
      phase?: string;
    };
    const input: Message[] = [];
    const output: Message[] = [];
    for (const { id, role, content, ordinal, phase, since } of rows) {
      const key = `message:${id}`;
      if (traced.has(key)) continue;
      if (role === "user" && (inputCreatedAt.get(id) ?? "") <= since) continue;
      inputCreatedAt.delete(id);
      markTraced(key);
      (role === "user" ? input : output).push({
        role,
        parts: [{ type: "text", content }],
        ordinal,
        ...(phase && { phase }),
      });
    }
    complete(
      `chat ${requestedModel ?? "model"}`,
      runId,
      turn.startedAt,
      turn.completedAt,
      turn.status === "failed",
      {
        "sentry.op": "gen_ai.chat",
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": requestedModel,
        ...(turn.nativeTurnRef?.driver && {
          "gen_ai.provider.name": providerName(turn.nativeTurnRef.driver),
        }),
        ...conversationAttributes(event.threadId),
        "gen_ai.input.messages": input.length
          ? yield* encodeMessages(input).pipe(Effect.orDie)
          : undefined,
        "gen_ai.output.messages": output.length
          ? yield* encodeMessages(output).pipe(Effect.orDie)
          : undefined,
        // Provider CLIs can report a whole turn, including tools, as a single usage interval.
        "t3.usage.scope": "provider_turn",
        "t3.usage.status": usage?.usageStatus,
        "t3.usage.has_subagents": usage?.hasSubagents,
        // A provider ledger can mix subagents and compaction across models. Never price those at the root model's rate.
        "t3.usage.other_input_tokens": usage?.otherUsage?.inputTokens,
        "t3.usage.other_output_tokens": usage?.otherUsage?.outputTokens,
        "t3.provider_turn.ordinal": turn.ordinal,
        "t3.provider_turn.status": turn.status,
        "gen_ai.response.model": responseModel,
        "gen_ai.usage.total_tokens":
          usage?.inputTokens !== undefined && usage.outputTokens !== undefined
            ? usage.inputTokens + usage.outputTokens
            : undefined,
        "gen_ai.usage.input_tokens": usage?.inputTokens,
        "gen_ai.usage.cache_read.input_tokens": usage?.cachedInputTokens,
        "gen_ai.usage.output_tokens": usage?.outputTokens,
        "gen_ai.usage.reasoning.output_tokens": usage?.reasoningTokens,
        "gen_ai.usage.cache_creation.input_tokens": usage?.cacheCreationTokens,
        "gen_ai.context.window_size": context?.maxTokens ?? undefined,
        "gen_ai.context.utilization": context?.maxTokens
          ? context.usedTokens / context.maxTokens
          : undefined,
      },
    );
  });

  const flushTurn = Effect.fnUntraced(function* (open: OpenRun) {
    const event = open.pendingTurn;
    if (!event) return;
    delete open.pendingTurn;
    yield* emitTurn(event);
  });

  const onProviderTurn = Effect.fnUntraced(function* (event: TurnEvent) {
    const turn = event.payload;
    if (turn.startedAt === null) return;
    const run = event.runId == null ? undefined : runs.get(event.runId);
    if (run && !run.span && !turn.turnTokenUsage?.localCommand) {
      const driver = turn.nativeTurnRef?.driver ?? drivers.get(run.instanceId);
      if (driver) run.attributes["gen_ai.provider.name"] = providerName(driver);
      run.attributes["gen_ai.agent.name"] = run.instanceId;
      run.span = startRun(run, true);
    }
    const key = `turn:${turn.id}`;
    if (traced.has(key)) return;
    // A root turn can finish before its last message is sealed. The next root turn or run
    // settlement is the boundary after that provider's final writes; keep only the turn metadata.
    const defer = readTurnMessages && run && turn.runAttemptId != null;
    if (defer && run.pendingTurn) yield* flushTurn(run);
    if (
      !TERMINAL_ITEM.has(turn.status) ||
      turn.completedAt === null ||
      isStale(turn.completedAt, event.occurredAt)
    )
      return;
    markTraced(key);
    if (defer) run.pendingTurn = event;
    else yield* emitTurn(event);
  });

  const onTurnItem = Effect.fnUntraced(function* (
    item: OrchestrationV2TurnItem,
    occurredAt: DateTime.Utc,
  ) {
    if (!TERMINAL_ITEM.has(item.status) || item.startedAt === null || item.completedAt === null) {
      return;
    }
    if (traced.has(`item:${item.id}`) || isStale(item.completedAt, occurredAt)) return;
    if (item.type === "assistant_message") {
      const run = item.runId === null ? undefined : runs.get(item.runId);
      if (
        privateMetadata &&
        run?.span &&
        item.status === "completed" &&
        !item.streaming &&
        item.delivery !== "async" &&
        (item.phase === undefined || item.phase === "final_answer") &&
        item.text.trim()
      ) {
        run.span.attribute("fork.run.final_answer_observed", true);
      }
      return;
    }
    const failed = item.status === "failed";
    if (item.type === "compaction") {
      markTraced(`item:${item.id}`);
      complete("fork.compaction", item.runId, item.startedAt, item.completedAt, failed, {
        "fork.compaction.before_tokens": item.beforeTokenCount ?? undefined,
        "fork.compaction.after_tokens": item.afterTokenCount ?? undefined,
      });
      return;
    }
    if (item.type === "handoff") {
      markTraced(`item:${item.id}`);
      complete("fork.provider_handoff", item.runId, item.startedAt, item.completedAt, failed, {
        "fork.handoff.strategy": item.strategy,
        "fork.handoff.to_model": clip(item.toModel),
      });
      return;
    }
    const name = toolName(item);
    if (name === undefined) return;
    markTraced(`item:${item.id}`);
    if (item.providerTurnId == null || item.toolNonExecutionKind !== undefined) {
      const op = `fork.${item.type}`;
      complete(op, item.runId, item.startedAt, item.completedAt, failed, {
        "sentry.op": op,
        ...conversationAttributes(item.threadId),
        "t3.run.id": item.runId ?? undefined,
      });
      return;
    }
    const attributes = {
      "sentry.op": "gen_ai.execute_tool",
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": name,
      "gen_ai.tool.call.result.size": toolResultBytes(item),
      "t3.subagent.thread.id":
        item.type === "subagent" ? (item.childThreadId ?? undefined) : undefined,
    };
    const spanName = `execute_tool ${name}`;
    // A phone can still steer this run or the user can revoke consent before it settles.
    if (canShareTools && item.runId && pendingToolCount < MAX_REMEMBERED) {
      const run = runs.get(item.runId) ?? finished.get(item.runId);
      if (run?.threadId === item.threadId && nanos(item.startedAt) >= run.startedAt) {
        const call =
          toolConfig?.desktopTools === "full" ? takeToolCall(toolConfig, item) : toolPreview(item);
        const bytes = call ? toolCallBytes(call) : 0;
        if (call && pendingBytes + bytes <= TOOL_BUFFER_BYTES) {
          pendingBytes += bytes;
          (run.pendingTools ??= []).push({
            name: spanName,
            startedAt: item.startedAt,
            completedAt: item.completedAt,
            failed,
            attributes,
            call,
            bytes,
          });
          pendingToolCount++;
          if (finished.has(item.runId)) yield* flushTools(item.runId, run);
          return;
        }
      }
    }
    complete(spanName, item.runId, item.startedAt, item.completedAt, failed, attributes);
  });

  // Resolution commits the answer before the adapter or a subsequent turn receives it.
  const onRuntimeRequest = (
    event: Extract<OrchestrationV2DomainEvent, { type: "runtime-request.updated" }>,
  ) => {
    const { payload: request, runId, occurredAt } = event;
    const metadata = privateMetadata
      ? {
          "fork.decision.ref": hashTelemetryId(request.id),
          "fork.thread.ref": hashTelemetryId(event.threadId),
          ...(runId && { "fork.run.ref": hashTelemetryId(runId) }),
          "fork.decision.response_mode": request.responseCapability.type,
          "sentry.op": "fork.decision",
        }
      : undefined;
    if (request.status === "pending") {
      const key = `pending:${request.id}`;
      if (metadata && !traced.has(key) && !isStale(request.createdAt, occurredAt)) {
        markTraced(key);
        complete("fork.decision.requested", runId, request.createdAt, request.createdAt, false, {
          ...metadata,
          "sentry.op": "fork.decision.requested",
          "fork.decision.kind": request.kind,
        });
      }
      return;
    }
    if (request.resolvedAt === null) return;
    if (traced.has(`request:${request.id}`) || isStale(request.resolvedAt, occurredAt)) return;
    markTraced(`request:${request.id}`);
    complete("fork.decision", runId, request.createdAt, request.resolvedAt, false, {
      ...metadata,
      "fork.decision.kind": request.kind,
      "fork.decision.status": request.status,
      "fork.decision.decision": request.decision,
    });
  };

  const onEvent = Effect.fnUntraced(function* ({ event, commandId }: OrchestrationV2StoredEvent) {
    now = Math.max(now, DateTime.toEpochMillis(event.occurredAt));
    switch (event.type) {
      case "context-transfer.created": {
        const transfer = event.payload;
        if (
          privateMetadata &&
          transfer.type === "subagent_spawn" &&
          transfer.targetRunId &&
          transfer.sourcePoint.runId
        )
          remember(spawnParents, transfer.targetRunId, transfer.sourcePoint.runId);
        return;
      }
      case "subagent.updated": {
        const child = event.payload;
        if (
          child.origin !== "provider_native" ||
          !TERMINAL_ITEM.has(child.status) ||
          child.startedAt === null ||
          child.completedAt === null ||
          isStale(child.completedAt, event.occurredAt)
        )
          return;
        // Claude reuses the same agent ID when a later turn resumes it.
        const key = `subagent:${child.id}:${child.runId}:${DateTime.toEpochMillis(child.startedAt)}`;
        if (traced.has(key)) return;
        markTraced(key);
        const name = `${child.driver} subagent`;
        complete(
          `invoke_agent ${name}`,
          child.runId,
          child.startedAt,
          child.completedAt,
          child.status === "failed",
          {
            ...conversationAttributes(child.threadId),
            "sentry.op": "gen_ai.invoke_agent",
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.agent.name": name,
            "gen_ai.provider.name": providerName(child.driver),
            "gen_ai.request.model": child.modelSelection?.model ?? child.model ?? undefined,
            "gen_ai.response.model": child.executedModel,
            "t3.subagent.status": child.status,
          },
        );
        return;
      }
      case "provider-thread.updated":
        if (privateMetadata)
          remember(drivers, event.payload.providerInstanceId, event.payload.driver);
        return;
      case "message.updated": {
        const message = event.payload;
        if (readTurnMessages && message.role === "user" && !inputCreatedAt.has(message.id)) {
          // On restart a recovered unread steer can be the first update we see for an old prompt.
          const requeued =
            commandId?.startsWith("command:unread-steer:") ||
            commandId?.startsWith("command:steer-follow-up:");
          remember(
            inputCreatedAt,
            message.id,
            requeued ? "" : DateTime.formatIso(message.createdAt),
            MAX_TRACED,
          );
        }
        return;
      }
      case "provider-turn.updated":
        return yield* onProviderTurn(event);
      case "turn-item.updated":
        return yield* onTurnItem(event.payload, event.occurredAt);
      case "runtime-request.updated":
        return onRuntimeRequest(event);
      default:
        if (event.type.startsWith("run.") && "modelSelection" in event.payload) {
          return yield* onRun(event.payload as OrchestrationV2Run, event.occurredAt);
        }
    }
  });

  const dreamResult = (
    run: OrchestrationV2Run,
    items: readonly OrchestrationV2TurnItem[],
    plans: readonly OrchestrationV2PlanArtifact[],
  ) => {
    const key = `dream-result:${run.id}`;
    if (traced.has(key) || run.completedAt === null) return;
    markTraced(key);
    const time = nanos(run.completedAt);
    const span = start(
      "fork.dream.result",
      (runs.get(run.id) ?? finished.get(run.id))?.span,
      time,
      {
        "sentry.op": "fork.dream.result",
        "fork.dream.thread_ref": hashTelemetryId(run.threadId),
        "fork.dream.run_ref": hashTelemetryId(run.id),
        "fork.dream.status": run.status,
        "fork.dream.assistant_output": items.some(
          (item) =>
            item.type === "assistant_message" && !item.streaming && item.text.trim().length > 0,
        ),
        "fork.dream.proposed_plan": plans.some(
          (plan) =>
            plan.runId === run.id && plan.kind === "proposed_plan" && plan.status !== "draft",
        ),
      },
    );
    span.end(time, run.status === "failed" ? Exit.fail("failed") : Exit.void);
  };
  const needsDreamResult = (run: OrchestrationV2Run) =>
    privateMetadata && !traced.has(`dream-result:${run.id}`);
  const flushToolSizes = Effect.gen(function* () {
    for (const [id, run] of runs) if (run.pendingTools) yield* flushTools(id, run, false);
  });
  return { onEvent, dreamResult, needsDreamResult, flushToolSizes };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    if (config.forkSentry === undefined) return;
    startRecordingOrigins();
    const sink = yield* EventSink.EventSinkV2;
    const recordingSince = yield* DateTime.now;
    let last = yield* (yield* EventStore.EventStoreV2).latestSequence();
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const identity = yield* ServerEnvironment.ServerEnvironmentIdentity.use(
      (service) => service.getEnvironmentId,
    ).pipe(Effect.provide(ServerEnvironment.layerIdentity));
    const readMessages = config.forkSentry.sampleTraces
      ? yield* ForkTurnMessages.make(recordingSince, config.forkSentry.desktopText)
      : undefined;
    const canShareTools =
      readMessages && config.forkSentry.desktopTools
        ? yield* ForkTurnMessages.makeToolConsent(recordingSince)
        : undefined;
    const tracing = yield* make(identity, readMessages, canShareTools, config.forkSentry);
    if (canShareTools) yield* Effect.addFinalizer(() => tracing.flushToolSizes);
    // The subscriber sees streaming updates; tracing each one would amplify the traffic it observes.
    const onStored = Effect.fnUntraced(
      function* (stored: OrchestrationV2StoredEvent) {
        last = stored.sequence;
        yield* tracing.onEvent(stored);
        const event = stored.event;
        if (
          config.forkSentry?.sampleTraces &&
          (event.type === "run.updated" || event.type === "run.created") &&
          event.threadId === `fork:dream:${event.payload.userMessageId}` &&
          tracing.needsDreamResult(event.payload) &&
          TERMINAL_RUN.has(event.payload.status) &&
          event.payload.completedAt !== null &&
          !isStale(event.payload.completedAt, event.occurredAt)
        ) {
          const run = event.payload;
          return yield* projection
            .getThreadRecords(run.threadId, ["turnItems", "plans"], {
              turnItemRunId: run.id,
              turnItemTypes: ["assistant_message"],
              turnItemStatuses: ["completed"],
            })
            .pipe(
              Effect.map(({ turnItems, plans }) => tracing.dreamResult(run, turnItems, plans)),
              Effect.ignore,
            );
        }
      },
      (effect, stored) =>
        effect.pipe(
          Effect.catchDefect(() =>
            Effect.logWarning("Fork agent tracing skipped an event", { type: stored.event.type }),
          ),
        ),
    );
    // Tracing must never stop orchestration; after a failure it resubscribes where it left off.
    yield* Stream.suspend(() => sink.stream({ afterSequence: last })).pipe(
      Stream.runForEach(onStored),
      Effect.tapCause((cause) => Effect.logWarning("Fork agent tracing stream failed", cause)),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- The scoped subscriber must rejoin after outages for the full server lifetime.
      Effect.retry(Schedule.spaced("5 seconds")),
      Effect.forkScoped,
    );
  }),
);
