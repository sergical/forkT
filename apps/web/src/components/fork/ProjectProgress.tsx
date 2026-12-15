import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  forkCoordinatorProjectId,
  type ScopedThreadRef,
  type OrchestrationV2RunStatus,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useProjects } from "../../state/entities";
import { forkMemory } from "../../state/forkMemory";
import { useEnvironmentQuery } from "../../state/query";
import { useEffect } from "react";

export function ProjectProgress({ thread }: { thread: ScopedThreadRef }) {
  const gt = useGT();
  const { environmentId, threadId } = thread;
  const allowed = useAtomValue(forkMemory.projectProgress.permissionAtom(environmentId));
  const projects = useProjects();
  const { data, refresh } = useEnvironmentQuery(
    allowed ? forkMemory.projectProgress.query({ environmentId, input: { threadId } }) : null,
  );
  const pending = allowed && !!data?.length;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A final delivery can land just after the last worker event.
  useEffect(() => {
    if (!pending) return;
    const check = () => {
      if (document.visibilityState === "visible") refresh();
    };
    const interval = window.setInterval(check, 30_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", check);
    };
  }, [pending, refresh]);
  if (!allowed || !data?.length) return null;

  const label = (status: OrchestrationV2RunStatus | OrchestrationV2Subagent["status"]) => {
    switch (status) {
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
  return (
    <div className="max-h-[25%] shrink-0 overflow-y-auto border-b border-border/60">
      <div className="chat-content-lane space-y-1 px-4 py-1 text-sm sm:px-0">
        {data.map((handoff) => {
          const projectId = forkCoordinatorProjectId(handoff.threadId);
          const name =
            projects.find((p) => p.environmentId === environmentId && p.id === projectId)?.title ??
            gt`Project coordinator`;
          const workers = handoff.workers;
          const active = workers.some(
            (worker) => worker.status === "running" || worker.status === "pending",
          );
          const waiting = workers.some((worker) => worker.status === "waiting");
          return (
            <div key={handoff.runId}>
              <Link
                className="flex min-h-7 items-center justify-between gap-3 rounded-sm font-medium hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11"
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId: handoff.threadId }}
              >
                <span className="truncate">{name}</span>
                <span className="shrink-0 text-xs font-normal text-muted-foreground">
                  {handoff.status !== "completed"
                    ? label(handoff.status)
                    : active
                      ? gt`Running`
                      : waiting
                        ? gt`Waiting`
                        : gt`Awaiting report`}
                </span>
              </Link>
              {workers.map((worker) => (
                <Link
                  key={worker.threadId}
                  to="/$environmentId/$threadId"
                  params={{ environmentId, threadId: worker.threadId }}
                  className="ms-1 flex min-h-7 items-center justify-between gap-3 border-s ps-3 hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11"
                >
                  <span className="truncate">{worker.title || gt`Worker`}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {label(worker.status)}
                  </span>
                </Link>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
