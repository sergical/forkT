import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import {
  forkCoordinatorProjectId,
  isForkMainCoordinatorThreadId,
} from "@t3tools/contracts/forkCoordinator";
import type { ProviderAdapterTurnMessage } from "@t3tools/provider-core/server/ProviderAdapter";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ServerConfig } from "../config.ts";

export const DesktopTextSince = Context.Reference<string | undefined>("fork/DesktopTextSince", {
  defaultValue: () => undefined,
});

export function markDesktopInput(
  command: OrchestrationV2ServerCommand,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  let id: string | undefined;
  switch (command.type) {
    case "message.dispatch":
      if (command.guestMessageId === undefined) id = command.messageId;
      break;
    case "thread.create":
      id = command.initialMessage?.messageId;
      break;
    case "runtime-request.respond":
      id =
        command.feedback === undefined
          ? `async-answer:${command.requestId}`
          : `approval-feedback:${command.requestId}`;
      break;
  }
  if (id === undefined) return events;
  return events.map((event) =>
    event.type === "message.updated" &&
    event.payload.id === id &&
    event.payload.role === "user" &&
    event.payload.createdBy === "user" &&
    (event.payload.creationSource === "web" || command.type === "runtime-request.respond") &&
    event.payload.context?.guest === undefined
      ? { ...event, payload: { ...event.payload, sentryDesktopInput: true as const } }
      : event,
  );
}

export const desktopTextEnabled = Effect.serviceOption(ServerConfig).pipe(
  Effect.map((config) => Option.getOrUndefined(config)?.forkSentry?.desktopText === true),
);

export const privateForkTraces = Effect.serviceOption(ServerConfig).pipe(
  Effect.map((config) => Option.getOrUndefined(config)?.forkSentry?.sampleTraces === true),
);

// Some orchestration ids embed an agent-supplied retry key or a provider's item id.
export function traceThread(thread: OrchestrationV2AppThread) {
  const role = isForkMainCoordinatorThreadId(thread.id)
    ? "main_coordinator"
    : forkCoordinatorProjectId(thread.id) !== null
      ? "project_coordinator"
      : thread.lineage.relationshipToParent === "subagent" || thread.delegatedFrom !== undefined
        ? "delegated_worker"
        : thread.id.startsWith("fork:dream:")
          ? "dream"
          : "ordinary";
  return {
    "fork.thread.role": role,
    "fork.project.ref": hashTelemetryId(thread.projectId),
    "fork.thread.ref": hashTelemetryId(thread.id),
    "fork.thread.root_ref": hashTelemetryId(thread.lineage.rootThreadId),
    ...(thread.lineage.parentThreadId && {
      "fork.thread.parent_ref": hashTelemetryId(thread.lineage.parentThreadId),
    }),
  };
}

export function traceMessage({ messageId, creationSource, createdBy }: ProviderAdapterTurnMessage) {
  return {
    "fork.message.ref": hashTelemetryId(messageId),
    ...(creationSource === "server" &&
      createdBy === "user" &&
      messageId.startsWith("async-answer:") && {
        "fork.decision.ref": hashTelemetryId(messageId.slice("async-answer:".length)),
      }),
  };
}
