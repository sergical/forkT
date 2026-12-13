import {
  forkCoordinatorProjectId,
  forkProjectHandoffThreadId,
  type OrchestrationV2Run,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type CommandId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type {
  ProjectionRecordFilter,
  ProjectionRecords,
} from "../orchestration-v2/ProjectionStore.ts";
import type { DispatchModes } from "../orchestration-v2/DispatchModeLimit.ts";

export const projectHandoffMessagePrefix = "message:project-handoff:";

const legacyHandoffBound: DispatchModes = {
  runtimeMode: "approval-required",
  interactionMode: "plan",
};

// Older coordinator runs have no stored modes. Follow their wake or continuation
// back to the handoff and use the most restrictive modes for that request.
export const readProjectHandoffModeBound = Effect.fn("readProjectHandoffModeBound")(function* <E>(
  run: OrchestrationV2Run | undefined,
  read: <K extends "runs" | "messages">(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, E>,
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
      sourceId = message?.delegatedCompletion?.parentRunId ?? message?.notification?.sourceRunId;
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
  "Reply with the project link and starting folder, then end your turn. forkT delivers the result or blocker to Main automatically. Do not call t3_thread_wait, check status, or request a separate report.";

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
      readonly coordinatorThreadId: ThreadId;
      readonly checkout?: ProjectHandoffCheckout;
    }
  | undefined
>("fork/ProjectHandoffRegistration", { defaultValue: () => undefined }) {}

export const ProjectHandoffWorker = Context.Reference<
  { readonly commandId: CommandId; readonly checkout: ProjectHandoffCheckout } | undefined
>("fork/ProjectHandoffWorker", { defaultValue: () => undefined });

export const projectHandoffWorkerThreadId = (commandId: CommandId) =>
  forkProjectHandoffThreadId(`worker:${hashTelemetryId(commandId)}`);
