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
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  isActiveProjectWorker,
  resolveOwnThreadDecision,
  resolveProjectHandoffStatus,
  resolveProjectThreadDecision,
} from "@t3tools/client-runtime/state/thread-status";
import * as Arr from "effect/Array";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { useProject, useQuietThreadShellSelector } from "../../state/entities";
import { forkMemory } from "../../state/forkMemory";
import { useEnvironmentQuery } from "../../state/query";
import { environmentThreadShells } from "../../state/threads";
import { useTruncatedTitleTooltip } from "../ui/shared-tooltip";
import { useSidebarDocked } from "../ui/sidebar";
import { useSidebarListedThreads } from "./sidebarListedThreads";

type Decision = ReturnType<typeof resolveProjectThreadDecision>;

const DECISIONS = ["approval", "input", "action"] as const;

type WorkerIsListed = (worker: ForkProjectHandoffProgress["workers"][number]) => boolean;

// One string, so a handoff re-renders only when one of its workers' decisions changes.
const workerDecisionsAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    (JSON.parse(key) as ReadonlyArray<ScopedThreadRef>)
      .map((ref) =>
        resolveProjectThreadDecision(get(environmentThreadShells.quietThreadShellAtom(ref))),
      )
      .join(),
  ),
);

const decisionClass = {
  approval: "text-amber-600 dark:text-amber-300/90",
  input: "text-indigo-600 dark:text-indigo-300/90",
  action: "text-indigo-600 dark:text-indigo-300/90",
} as const;

function useStatusLabel() {
  const gt = useGT();
  return (
    status:
      | OrchestrationV2RunStatus
      | OrchestrationV2Subagent["status"]
      | Decision
      | "awaiting_report",
  ) => {
    switch (status) {
      case "awaiting_report":
        return gt`Awaiting report`;
      case "approval":
        return gt`Needs approval`;
      case "input":
        return gt`Needs input`;
      case "action":
        return gt`Needs you`;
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
  const docked = useSidebarDocked();
  const listed = useSidebarListedThreads((state) => state.keys);
  const allowed = useAtomValue(forkMemory.projectProgress.permissionAtom(environmentId));
  const { data } = useEnvironmentQuery(
    allowed ? forkMemory.projectProgress.query({ environmentId, input: { threadId } }) : null,
  );
  if (!allowed || !data?.length) return null;
  const isListed: WorkerIsListed = (worker) =>
    docked && listed.has(scopedThreadKey(scopeThreadRef(environmentId, worker.threadId)));
  // A handoff is left to the sidebar only while it lists the handoff's workers, every one still
  // at it included. A queued handoff has none, so it stays here.
  const covered = (handoff: ForkProjectHandoffProgress) =>
    handoff.workers.some(isListed) &&
    handoff.workers.every(
      (worker) =>
        isListed(worker) || !(isActiveProjectWorker(worker.status) || worker.status === "waiting"),
    );
  const groups = Object.entries(
    Arr.groupBy(data, (handoff): string =>
      handoff.request ? `message:${handoff.request.messageId}` : `run:${handoff.runId}`,
    ),
  )
    .map(([key, handoffs]) => ({
      key,
      handoffs,
      shown: handoffs.filter((handoff) => !covered(handoff)),
    }))
    // The report count of a shared request shows either way.
    .filter((group) => group.handoffs[0].request !== undefined || group.shown.length > 0);
  if (groups.length === 0) return null;
  return (
    <div className="max-h-[25%] shrink-0 overflow-y-auto border-b border-border/60 sm:px-5">
      <div className="chat-content-lane divide-y divide-border/60 px-4 text-sm sm:px-0">
        {groups.map((group) => (
          <Request
            key={group.key}
            environmentId={environmentId}
            handoffs={group.handoffs}
            shown={group.shown}
            isListed={isListed}
            nameWork={group.shown.length === 0 && groups.length > 1}
          />
        ))}
      </div>
    </div>
  );
}

function Request({
  environmentId,
  handoffs,
  shown,
  isListed,
  nameWork,
}: {
  environmentId: EnvironmentId;
  handoffs: ReadonlyArray<ForkProjectHandoffProgress>;
  shown: ReadonlyArray<ForkProjectHandoffProgress>;
  isListed: WorkerIsListed;
  /** Several bare counts need telling apart. */
  nameWork: boolean;
}) {
  const gt = useGT();
  const request = handoffs[0]?.request;
  const items = shown.map((handoff) => (
    <Handoff
      key={handoff.runId}
      environmentId={environmentId}
      handoff={handoff}
      isListed={isListed}
    />
  ));
  if (request === undefined) return <div className="py-1">{items}</div>;
  const summary = gt`${{ received: request.reportsReceived }} of ${{ total: request.handoffs }} reports received`;
  return (
    <div role="group" aria-label={summary} className="space-y-1 py-1">
      <div className="truncate pt-1 text-xs text-muted-foreground tabular-nums">
        {summary}
        {nameWork ? (
          <bdi> · {handoffs.flatMap((handoff) => handoff.title ?? []).join(", ")}</bdi>
        ) : null}
      </div>
      {items}
    </div>
  );
}

function Handoff({
  environmentId,
  handoff,
  isListed,
}: {
  environmentId: EnvironmentId;
  handoff: ForkProjectHandoffProgress;
  isListed: WorkerIsListed;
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
  // A coordinator serves several handoffs, so only its own requests count; workers show theirs.
  const coordinatorDecision = useQuietThreadShellSelector(
    { environmentId, threadId: handoff.threadId },
    resolveOwnThreadDecision,
  );
  const decisions = useAtomValue(
    workerDecisionsAtom(
      JSON.stringify(
        handoff.workers.map((worker) => scopeThreadRef(environmentId, worker.threadId)),
      ),
    ),
  ).split(",");
  const workers = handoff.workers.map((worker, index) => ({
    ...worker,
    decision: DECISIONS.find((decision) => decision === decisions[index]) ?? null,
  }));
  const status = resolveProjectHandoffStatus({
    status: handoff.status,
    workers,
    coordinatorDecision,
  });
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
          <span
            className={`whitespace-nowrap ${
              status === "approval" || status === "input" || status === "action"
                ? decisionClass[status]
                : ""
            }`}
          >
            {label(status)}
          </span>
        </span>
      </Link>
      {/* The status and tally count every worker; the rows the sidebar lists are not repeated. */}
      {workers.map((worker) =>
        isListed(worker) ? null : (
          <Worker key={worker.threadId} environmentId={environmentId} worker={worker} />
        ),
      )}
    </div>
  );
}

function Worker({
  environmentId,
  worker,
}: {
  environmentId: EnvironmentId;
  worker: ForkProjectHandoffProgress["workers"][number] & { readonly decision: Decision };
}) {
  const gt = useGT();
  const label = useStatusLabel();
  const { decision } = worker;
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
