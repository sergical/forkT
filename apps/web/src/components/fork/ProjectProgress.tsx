import { type ForkProjectHandoffProgress } from "@t3tools/contracts/rpc";
import {
  type OrchestrationV2RunStatus,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { forkCoordinatorProjectId } from "@t3tools/contracts/forkCoordinator";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { ProjectId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as Arr from "effect/Array";
import { useGT } from "gt-react";
import { useProject, useQuietThreadShellSelector } from "../../state/entities";
import { forkMemory } from "../../state/forkMemory";
import { useEnvironmentQuery } from "../../state/query";
import { useTruncatedTitleTooltip } from "../ui/shared-tooltip";

type Decision = "approval" | "input" | null;

// A coordinator serves several handoffs, so only its own requests count; workers show theirs.
const ownDecision = (shell: EnvironmentThreadShell | null): Decision =>
  shell?.hasPendingApprovals ? "approval" : shell?.hasPendingUserInput ? "input" : null;
const workerDecision = (shell: EnvironmentThreadShell | null): Decision =>
  shell?.hasPendingApprovals || shell?.pendingSubagentRequest === "approval"
    ? "approval"
    : shell?.hasPendingUserInput || shell?.pendingSubagentRequest === "user_input"
      ? "input"
      : null;

const decisionClass = {
  approval: "text-amber-600 dark:text-amber-300/90",
  input: "text-indigo-600 dark:text-indigo-300/90",
} as const;

function useStatusLabel() {
  const gt = useGT();
  return (status: OrchestrationV2RunStatus | OrchestrationV2Subagent["status"] | Decision) => {
    switch (status) {
      case "approval":
        return gt`Needs approval`;
      case "input":
        return gt`Needs input`;
      case "waiting":
        return gt`Waiting`;
      case "preparing":
      case "starting":
      case "running":
        return gt`Running`;
      case "completed":
        return gt`Completed`;
      case "failed":
        return gt`Failed`;
      case "cancelled":
        return gt`Cancelled`;
      case "interrupted":
        return gt`Interrupted`;
      case "rolled_back":
        return gt`Rolled back`;
      default:
        return gt`Queued`;
    }
  };
}

export function ProjectProgress({ thread }: { thread: ScopedThreadRef }) {
  const { environmentId, threadId } = thread;
  const allowed = useAtomValue(forkMemory.projectProgress.permissionAtom(environmentId));
  const { data } = useEnvironmentQuery(
    allowed ? forkMemory.projectProgress.query({ environmentId, input: { threadId } }) : null,
  );
  if (!allowed || !data?.length) return null;
  const groups = Arr.groupBy(data, (handoff): string =>
    handoff.request ? `message:${handoff.request.messageId}` : `run:${handoff.runId}`,
  );
  return (
    <div className="max-h-[25%] shrink-0 overflow-y-auto border-b border-border/60">
      <div className="chat-content-lane divide-y divide-border/60 px-4 text-sm sm:px-0">
        {Object.entries(groups).map(([key, handoffs]) => (
          <Request key={key} environmentId={environmentId} handoffs={handoffs} />
        ))}
      </div>
    </div>
  );
}

function Request({
  environmentId,
  handoffs,
}: {
  environmentId: EnvironmentId;
  handoffs: ReadonlyArray<ForkProjectHandoffProgress>;
}) {
  const gt = useGT();
  const request = handoffs[0]?.request;
  const items = handoffs.map((handoff) => (
    <Handoff key={handoff.runId} environmentId={environmentId} handoff={handoff} />
  ));
  if (request === undefined) return <div className="py-1">{items}</div>;
  const summary = gt`${{ received: request.reportsReceived }} of ${{ total: request.handoffs }} reports received`;
  return (
    <div role="group" aria-label={summary} className="space-y-1 py-1">
      <div className="truncate pt-1 text-xs text-muted-foreground tabular-nums">{summary}</div>
      {items}
    </div>
  );
}

function Handoff({
  environmentId,
  handoff,
}: {
  environmentId: EnvironmentId;
  handoff: ForkProjectHandoffProgress;
}) {
  const gt = useGT();
  const label = useStatusLabel();
  const projectId = forkCoordinatorProjectId(handoff.threadId);
  const project = useProject(
    projectId ? scopeProjectRef(environmentId, ProjectId.make(projectId)) : null,
  );
  const name = project?.title ?? gt`Project coordinator`;
  const title = handoff.title ?? name;
  const { titleRef, trigger } = useTruncatedTitleTooltip(title);
  const coordinatorDecision = useQuietThreadShellSelector(
    { environmentId, threadId: handoff.threadId },
    ownDecision,
  );
  // Handoffs queue in their coordinator, so its open request belongs to the one whose run started.
  const decision =
    handoff.status === "starting" || handoff.status === "running" || handoff.status === "waiting"
      ? coordinatorDecision
      : null;
  const { workers } = handoff;
  // Yielding interrupts the coordinator turn while its workers continue.
  const working = workers.some(
    (worker) => worker.status === "running" || worker.status === "pending",
  );
  const waiting = workers.some((worker) => worker.status === "waiting");
  const yielded = handoff.status === "interrupted" && (working || waiting);
  const status =
    decision !== null
      ? label(decision)
      : handoff.status !== "completed" && !yielded
        ? label(handoff.status)
        : yielded || waiting
          ? gt`Waiting`
          : working
            ? gt`Running`
            : gt`Awaiting report`;
  const done = workers.filter((worker) => worker.status === "completed").length;
  const failed = workers.filter((worker) => worker.status === "failed").length;
  const tally = [
    ...(workers.length > 1 ? [gt`${{ done }} of ${{ total: workers.length }} done`] : []),
    ...(failed > 0 ? [gt`${{ failed }} failed`] : []),
  ];
  return (
    <div>
      <Link
        {...trigger}
        className="flex min-h-7 items-center justify-between gap-3 rounded-sm font-medium hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11"
        to="/$environmentId/$threadId"
        params={{ environmentId, threadId: handoff.threadId }}
      >
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="truncate" ref={titleRef}>
            {title}
          </span>
          {handoff.title === undefined ? null : (
            <span className="max-w-[40%] shrink-0 truncate text-xs font-normal text-muted-foreground">
              {name}
            </span>
          )}
        </span>
        <span className="flex max-w-1/2 shrink-0 flex-wrap justify-end gap-x-1 text-right text-xs font-normal text-muted-foreground tabular-nums">
          {tally.map((part) => (
            <span key={part} className="whitespace-nowrap">
              {part} ·
            </span>
          ))}
          <span className={`whitespace-nowrap ${decision === null ? "" : decisionClass[decision]}`}>
            {status}
          </span>
        </span>
      </Link>
      {workers.map((worker) => (
        <Worker key={worker.threadId} environmentId={environmentId} worker={worker} />
      ))}
    </div>
  );
}

function Worker({
  environmentId,
  worker,
}: {
  environmentId: EnvironmentId;
  worker: ForkProjectHandoffProgress["workers"][number];
}) {
  const gt = useGT();
  const label = useStatusLabel();
  const decision = useQuietThreadShellSelector(
    { environmentId, threadId: worker.threadId },
    workerDecision,
  );
  return (
    <Link
      to="/$environmentId/$threadId"
      params={{ environmentId, threadId: worker.threadId }}
      className="ms-1 flex min-h-7 items-center justify-between gap-3 border-s ps-3 hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11"
    >
      <span className="truncate">{worker.title || gt`Worker`}</span>
      <span
        className={`shrink-0 text-xs ${decision === null ? "text-muted-foreground" : decisionClass[decision]}`}
      >
        {label(decision ?? worker.status)}
      </span>
    </Link>
  );
}
