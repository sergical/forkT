import {
  type OrchestrationV2AppThreadLineage,
  type OrchestrationV2Run,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import {
  forkCoordinatorProjectId,
  forkProjectHandoffThreadId,
} from "@t3tools/contracts/forkCoordinator";
import {
  type MessageId,
  type NodeId,
  type RunId,
  type CommandId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type {
  ProjectionRecordFilter,
  ProjectionRecords,
} from "../orchestration-v2/ProjectionStore.ts";
import type { DispatchModes } from "../orchestration-v2/DispatchModeLimit.ts";

export const projectHandoffMessagePrefix = "message:project-handoff:";

export function projectHandoffWakeParent(
  message: OrchestrationV2ConversationMessage | undefined,
  taskRun: (taskId: NodeId) => RunId | null | undefined,
): RunId | undefined {
  const parent = message?.delegatedCompletion?.parentRunId ?? message?.notification?.sourceRunId;
  if (parent !== undefined) return parent;
  const source = message?.notification?.source;
  // Older delegated question wakes recorded the worker without its spawning run.
  if (
    message?.id.startsWith("message:delegated-task-question:") &&
    source?.kind === "delegated_task" &&
    source.taskIds.length === 1
  ) {
    return taskRun(source.taskIds[0]!) ?? undefined;
  }
}

type ReadHandoffRecords<E> = <K extends "runs" | "messages" | "subagents">(
  threadId: ThreadId,
  fields: ReadonlyArray<K>,
  filter: ProjectionRecordFilter,
) => Effect.Effect<ProjectionRecords<K>, E>;

export const readProjectHandoffWakeParent = Effect.fn("readProjectHandoffWakeParent")(function* <E>(
  threadId: ThreadId,
  message: OrchestrationV2ConversationMessage | undefined,
  read: ReadHandoffRecords<E>,
) {
  const parent = projectHandoffWakeParent(message, () => undefined);
  const source = message?.notification?.source;
  if (parent !== undefined || source?.kind !== "delegated_task") return parent;
  const { subagents } = yield* read(threadId, ["subagents"], { subagentIds: source.taskIds });
  return projectHandoffWakeParent(message, (id) => subagents.find((task) => task.id === id)?.runId);
});

export const ProjectHandoffYield = Context.Reference<
  { readonly taskId: NodeId; readonly mcpCredentialId: string } | undefined
>("fork/ProjectHandoffYield", {
  defaultValue: () => undefined,
});

export const PROJECT_HANDOFF_YIELD_TITLE = "Coordinator yielded to workers";
export const PROJECT_HANDOFF_YIELD_REASON = "Coordinator yielded while its workers continue.";

const legacyHandoffBound: DispatchModes = {
  runtimeMode: "approval-required",
  interactionMode: "plan",
};

// Older coordinator runs have no stored modes. Follow their wake or continuation
// back to the handoff and use the most restrictive modes for that request.
export const readProjectHandoffModeBound = Effect.fn("readProjectHandoffModeBound")(function* <E>(
  run: OrchestrationV2Run | undefined,
  read: ReadHandoffRecords<E>,
  currentMessage?: OrchestrationV2ConversationMessage,
) {
  while (run !== undefined) {
    if (run.projectHandoffModeBound !== undefined) return run.projectHandoffModeBound;
    if (forkCoordinatorProjectId(run.threadId) === null) return;
    if (run.userMessageId.startsWith(projectHandoffMessagePrefix)) return legacyHandoffBound;
    let sourceId =
      run.restartContinuationOfRunId ??
      run.usageLimitContinuationOfRunId ??
      run.manualContinuationOfRunId;
    if (sourceId === undefined) {
      const message =
        currentMessage?.id === run.userMessageId
          ? currentMessage
          : (yield* read(run.threadId, ["messages"], { messageIds: [run.userMessageId] }))
              .messages[0];
      sourceId = yield* readProjectHandoffWakeParent(run.threadId, message, read);
    }
    if (sourceId === undefined) return;
    const {
      runs: [source],
    } = yield* read(run.threadId, ["runs"], { runIds: [sourceId] });
    if (source === undefined || source.ordinal >= run.ordinal) return legacyHandoffBound;
    run = source;
  }
});

export const ProjectHandoffRunModeBound = Context.Reference<
  { readonly messageId: MessageId; readonly modes: DispatchModes } | undefined
>("fork/ProjectHandoffRunModeBound", { defaultValue: () => undefined });

export const PROJECT_HANDOFF_NEXT =
  "Continue with the other projects and any questions for Main in this message. Once all requests are accounted for, reply with every project link and starting folder and end the turn. Results return automatically. Do not poll, wait or request a separate report.";

export interface ProjectHandoffCheckout {
  readonly checkoutPath: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
}

// Only the authorized handoff installs this value. A client-chosen message or command ID cannot register a return.
export class ProjectHandoffRegistration extends Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly environmentId: EnvironmentId;
      readonly sourceThreadId: ThreadId;
      /** The Main message whose turn made the handoff; groups handoffs from one request. */
      readonly sourceMessageId: MessageId;
      readonly coordinatorThreadId: ThreadId;
      readonly title: string;
      readonly checkout?: ProjectHandoffCheckout;
    }
  | undefined
>("fork/ProjectHandoffRegistration", { defaultValue: () => undefined }) {}

export type ProjectHandoffRef = NonNullable<OrchestrationV2AppThreadLineage["projectHandoff"]>;

export const ProjectHandoffWorker = Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly checkout: ProjectHandoffCheckout;
      readonly request: ProjectHandoffRef | undefined;
    }
  | undefined
>("fork/ProjectHandoffWorker", { defaultValue: () => undefined });

export const projectHandoffWorkerThreadId = (commandId: CommandId) =>
  forkProjectHandoffThreadId(`worker:${hashTelemetryId(commandId)}`);
