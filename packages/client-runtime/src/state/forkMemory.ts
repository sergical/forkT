import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type ForkDreamDecideInput, type ForkDreamReview } from "@t3tools/contracts/forkDream";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentShellState } from "./shell.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  createGuardedEnvironmentRpcQuery,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

/** `decided` lasts until the review is fetched again, which is what then holds the decision. */
export type DreamDecisionState =
  | { readonly status: "idle" | "deciding" }
  | { readonly status: "decided"; readonly review: ForkDreamReview }
  | { readonly status: "failed"; readonly error: string };

/** An unchanged review keeps its identity when fetched again, so only the time tells fetches apart. */
const fetchedAt = (result: AsyncResult.AsyncResult<unknown, unknown>) => {
  const success = AsyncResult.isFailure(result)
    ? Option.getOrUndefined(result.previousSuccess)
    : result;
  return success !== undefined && AsyncResult.isSuccess(success) ? success.timestamp : undefined;
};

export function createForkMemoryAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  shellState: (id: EnvironmentId) => Atom.Atom<EnvironmentShellState>,
  threadShell: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>,
) {
  // Bumped after a save or forget from this client, so every list and detail refetches.
  const changes = Atom.family((_environmentId: EnvironmentId) => Atom.make(0).pipe(Atom.keepAlive));
  const refreshTrigger = ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
    changes(environmentId);
  const dreamChanges = Atom.family((id: EnvironmentId) =>
    Atom.make((get) => {
      const shell = get(shellState(id));
      return `${shell.generation}/${shell.dreamResultSequence ?? 0}`;
    }),
  );
  const dreamRefresh = ({
    environmentId,
    input,
  }: {
    environmentId: EnvironmentId;
    input: { threadId?: ThreadId };
  }) =>
    Atom.make((get) => {
      // Reusing a finished Dream creates a new receipt without another Dream run.
      const completedAt = input.threadId
        ? get(threadShell({ environmentId, threadId: input.threadId }))?.latestRun?.completedAt
        : undefined;
      return `${get(dreamChanges(environmentId))}/${completedAt ?? ""}/${get(changes(environmentId))}`;
    });
  const decisionKey = ({
    environmentId,
    input,
  }: {
    environmentId: EnvironmentId;
    input: Pick<ForkDreamDecideInput, "threadId" | "suggestionId">;
  }) => JSON.stringify([environmentId, input.threadId, input.suggestionId]);
  const dreamReview = createGuardedEnvironmentRpcQuery(runtime, {
    label: "fork-dream:review",
    tag: WS_METHODS.forkDreamReview,
    refreshTrigger: dreamRefresh,
  });
  type FetchedReview = ReturnType<typeof dreamReview.query>;
  type DecisionRequest =
    | Exclude<DreamDecisionState, { status: "decided" }>
    | {
        readonly status: "decided";
        readonly review: ForkDreamReview;
        readonly query: FetchedReview;
        readonly decidedAfter: number | undefined;
      };
  const decisionRequests = Atom.family((_key: string) =>
    Atom.make<DecisionRequest>({ status: "idle" }).pipe(Atom.setIdleTTL(0)),
  );
  const decisionStates = Atom.family((key: string) =>
    Atom.make((get): DreamDecisionState => {
      const request = get(decisionRequests(key));
      if (request.status !== "decided") return request;
      return fetchedAt(get(request.query)) === request.decidedAfter ? request : { status: "idle" };
    }).pipe(Atom.setIdleTTL(0)),
  );
  return {
    dreamReview,
    dreamDecisionState: (thread: ScopedThreadRef, suggestionId: string) =>
      decisionStates(
        decisionKey({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId, suggestionId },
        }),
      ),
    projectProgress: createGuardedEnvironmentRpcQuery(runtime, {
      label: "fork-coordinator:progress",
      tag: WS_METHODS.forkProjectProgress,
      refreshTrigger: ({ environmentId, input }) =>
        Atom.make((get) => {
          const run = get(threadShell({ environmentId, threadId: input.threadId }))?.latestRun;
          const shell = get(shellState(environmentId));
          return `${shell.generation}/${shell.projectWorkSequence}/${run?.runId}/${run?.status}`;
        }),
    }),
    dreamResults: createGuardedEnvironmentRpcQuery(runtime, {
      label: "fork-dream:results",
      tag: WS_METHODS.forkDreamResults,
      refreshTrigger: dreamRefresh,
    }),
    decideDream: createEnvironmentRpcCommand(runtime, {
      label: "fork-dream:decide",
      tag: WS_METHODS.forkDreamDecide,
      concurrency: { mode: "singleFlight", key: decisionKey },
      onStart: (target, registry) =>
        registry.set(decisionRequests(decisionKey(target)), { status: "deciding" }),
      onSettled: (target, registry, exit) =>
        Effect.sync(() => {
          const { environmentId, input } = target;
          const query = dreamReview.query({ environmentId, input: { threadId: input.threadId } });
          registry.set(
            decisionRequests(decisionKey(target)),
            Exit.isSuccess(exit)
              ? {
                  status: "decided",
                  review: exit.value,
                  query,
                  decidedAfter: fetchedAt(registry.get(query)),
                }
              : { status: "failed", error: String(Cause.squash(exit.cause)) },
          );
          if (Exit.isSuccess(exit)) registry.update(changes(environmentId), (value) => value + 1);
          registry.refresh(query);
        }),
    }),
    startDream: createEnvironmentRpcCommand(runtime, {
      label: "fork:start-dream",
      tag: WS_METHODS.forkDreamStart,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.update(changes(target.environmentId), (value) => value + 1)),
    }),
    suggestProjects: createEnvironmentRpcCommand(runtime, {
      label: "fork:suggest-projects",
      tag: WS_METHODS.forkSuggestProjects,
    }),
    openCoordinator: createEnvironmentRpcCommand(runtime, {
      label: "fork:open-coordinator",
      tag: WS_METHODS.forkCoordinatorOpen,
    }),
    changes,
    index: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "fork-memory:index",
      tag: WS_METHODS.forkMemoryIndex,
      staleTimeMs: 0,
      refreshTrigger,
    }),
    get: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "fork-memory:get",
      tag: WS_METHODS.forkMemoryGet,
      staleTimeMs: 0,
      refreshTrigger,
    }),
    history: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "fork-memory:history",
      tag: WS_METHODS.forkMemoryHistory,
      staleTimeMs: 0,
      refreshTrigger,
    }),
    save: createEnvironmentRpcCommand(runtime, {
      label: "fork-memory:save",
      tag: WS_METHODS.forkMemorySave,
    }),
    forget: createEnvironmentRpcCommand(runtime, {
      label: "fork-memory:forget",
      tag: WS_METHODS.forkMemoryForget,
    }),
    automaticChanges: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "fork-memory:automatic-changes",
      tag: WS_METHODS.forkMemoryChanges,
      staleTimeMs: 0,
      refreshTrigger,
    }),
    undo: createEnvironmentRpcCommand(runtime, {
      label: "fork-memory:undo",
      tag: WS_METHODS.forkMemoryUndo,
      onSettled: (target, registry, exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit)) return;
          registry.update(changes(target.environmentId), (value) => value + 1);
          const dream = /^dream:(.+)$/u.exec(target.input.batchId)?.[1];
          if (dream !== undefined)
            registry.refresh(
              dreamReview.query({
                environmentId: target.environmentId,
                input: { threadId: dream as ThreadId },
              }),
            );
        }),
    }),
  };
}

export {
  dreamChangeActions,
  dreamChangesLabel,
  dreamDecisions,
  dreamEditStatuses,
  dreamMemoryKinds,
  dreamResultLabel,
  dreamReviewNote,
  dreamSuggestionsLabel,
} from "./forkDreamCopy.ts";
