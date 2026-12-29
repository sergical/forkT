import type {
  OrchestrationV2RunStatus,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { resolveThreadConnectionStatus, type EnvironmentThreadShell } from "./models.ts";
import { hasUnseenPermissionDenial, hasUnseenRunFailure } from "./threadSettled.ts";

export type ThreadListStatus =
  | "connecting"
  | "reconnecting"
  | "offline"
  | "approval"
  | "input"
  | "action"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

export type ThreadListStatusInput = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
> & {
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest"> | undefined;
};

export type ThreadUnseenCompletionInput = Pick<EnvironmentThreadShell, "latestRun"> & {
  readonly lastVisitedAt?: string | null | undefined;
  readonly source?:
    | Pick<EnvironmentThreadShell["source"], "latestRunQuiet" | "lastResultAt">
    | undefined;
};

export type ThreadListRowStatusInput = ThreadListStatusInput &
  ThreadUnseenCompletionInput &
  Parameters<typeof hasUnseenPermissionDenial>[0];

export function hasUnseenCompletion(thread: ThreadUnseenCompletionInput): boolean {
  // A scheduled check that said nothing has no result to mark Done, but the one before it may.
  const completedAtMs =
    thread.source?.latestRunQuiet === true
      ? (thread.source.lastResultAt?.epochMilliseconds ?? NaN)
      : Date.parse(thread.latestRun?.completedAt ?? "");
  if (Number.isNaN(completedAtMs)) return false;
  if (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled") {
    return false;
  }
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

export function needsProjectThreadDecision(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "hasActionableProposedPlan"
    | "source"
  >,
): boolean {
  return (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null ||
    (thread.pendingGuestMessageCount ?? 0) > 0 ||
    thread.hasActionableProposedPlan ||
    thread.source.pendingRuntimeRequest?.userOnly === true
  );
}

/**
 * The workers an open project folder lists without its full history, apart from the rest: each
 * one that needs you, and every worker of a Main request while one of them is busy or needs you.
 */
export function partitionProjectFolderWorkers<
  T extends ThreadListRowStatusInput &
    Parameters<typeof needsProjectThreadDecision>[0] &
    Pick<EnvironmentThreadShell, "lineage">,
>(workers: ReadonlyArray<T>) {
  const liveRequests = new Set<string>();
  for (const worker of workers) {
    const request = worker.lineage.projectHandoff;
    if (request === undefined) continue;
    const status = resolveThreadListRowStatus(worker);
    if (
      needsProjectThreadDecision(worker) ||
      status === "preparing" ||
      status === "working" ||
      status === "waiting"
    ) {
      liveRequests.add(request.id);
    }
  }
  const listed: T[] = [];
  const unlisted: T[] = [];
  for (const worker of workers) {
    const request = worker.lineage.projectHandoff;
    const show =
      needsProjectThreadDecision(worker) || (request !== undefined && liveRequests.has(request.id));
    (show ? listed : unlisted).push(worker);
  }
  return { listed, unlisted };
}

/** What a project thread needs from you. A guest's message does not stop its work. */
export function resolveProjectThreadDecision(thread: ThreadListStatusInput | null | undefined) {
  const request = thread ? resolveThreadRequest(thread) : null;
  return request === "request" ? null : request;
}

/** The thread's own open request, not one a subagent of it raised. */
export function resolveOwnThreadDecision(thread: ThreadListStatusInput | null | undefined) {
  return resolveProjectThreadDecision(thread && { ...thread, pendingSubagentRequest: null });
}

type ProjectThreadDecision = ReturnType<typeof resolveProjectThreadDecision>;

/**
 * The one status of a Main request's handoff: what you must answer first, then a running
 * worker, which wins over the coordinator's yielded or waiting turn.
 */
export function resolveProjectHandoffStatus(input: {
  readonly status: OrchestrationV2RunStatus;
  readonly workers: ReadonlyArray<{
    readonly status: OrchestrationV2Subagent["status"];
    readonly decision: ProjectThreadDecision;
  }>;
  /** The coordinator's own open request. It counts only while this handoff's run is active. */
  readonly coordinatorDecision: ProjectThreadDecision;
}) {
  const { status, workers, coordinatorDecision } = input;
  const ownsRequest = status === "starting" || status === "running" || status === "waiting";
  if (ownsRequest && coordinatorDecision !== null) return coordinatorDecision;
  // Nothing proceeds once every worker still at it needs you.
  const active = workers.filter((worker) => isActiveProjectWorker(worker.status));
  const open = active.length > 0 ? active : workers.filter((worker) => worker.status === "waiting");
  if (open.length > 0 && open.every((worker) => worker.decision !== null)) {
    const urgent = (["approval", "input", "action"] as const).find((decision) =>
      open.some((worker) => worker.decision === decision),
    );
    if (urgent !== undefined) return urgent;
  }
  if (active.length > 0) return "running";
  const waiting = open.length > 0;
  // Yielding interrupts the coordinator turn while its workers continue.
  if (status !== "completed" && !(status === "interrupted" && waiting)) return status;
  return waiting ? "waiting" : "awaiting_report";
}

export function isActiveProjectWorker(status: OrchestrationV2Subagent["status"]) {
  return status === "running" || status === "pending";
}

/** Input with no question to answer: the agent waits on work only the user can finish. */
export function waitsOnlyOnUserAction(
  thread: Pick<
    ThreadListStatusInput,
    "pendingSubagentRequest" | "source" | "pendingBackgroundTasks"
  >,
): boolean {
  return (
    thread.pendingSubagentRequest !== "user_input" &&
    thread.source?.pendingRuntimeRequest?.kind !== "user_input" &&
    (thread.pendingBackgroundTasks ?? []).some((task) => task.needsUserAction === true)
  );
}

export function resolveThreadRequest(thread: ThreadListStatusInput) {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return waitsOnlyOnUserAction(thread) ? "action" : "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  return null;
}

export function resolveThreadListStatus(thread: ThreadListStatusInput): ThreadListStatus {
  const request = resolveThreadRequest(thread);
  if (request) return request;
  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (connectionStatus !== null) return connectionStatus;
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (thread.runtime?.status === "preparing") {
    return "preparing";
  }
  if (
    thread.runtime !== null &&
    ["queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.remoteWorking) return "working";
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListRowStatus(thread: ThreadListRowStatusInput): ThreadListStatus {
  const status = resolveThreadListStatus(thread);
  // To everything but the row, a run that ended on blocked tool calls is a finished one.
  if (status === "ready" && hasUnseenPermissionDenial(thread)) return "action";
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

/** Whether a row steps back visually: it is busy, or it is read and has nothing new. */
export function shouldRecedeThreadListRow(input: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly isActive: boolean;
  readonly isSelected: boolean;
}): boolean {
  if (
    input.isActive ||
    input.isSelected ||
    input.status === "input" ||
    input.status === "action" ||
    input.status === "request"
  ) {
    return false;
  }
  if (input.status === "preparing" || input.status === "working" || input.status === "waiting") {
    return true;
  }
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}
