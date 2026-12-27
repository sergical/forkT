import type { OrchestrationV2PlanArtifact } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { findListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import type { useQuietThreadProjection } from "../../state/entities";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { inboxDecisionKey, useInboxDecisions } from "./inboxDecisionQueue";

function isInboxThread(thread: EnvironmentThreadShell) {
  return (
    thread.archivedAt == null &&
    thread.deletedAt == null &&
    (thread.hasPendingApprovals ||
      thread.hasPendingUserInput ||
      thread.hasActionableProposedPlan ||
      thread.source.pendingRuntimeRequest?.userOnly === true)
  );
}

type InboxProjection = NonNullable<ReturnType<typeof useQuietThreadProjection>>["projection"];

function inboxPlans(thread: EnvironmentThreadShell, projection: InboxProjection) {
  // A plan-mode provider can format the original Dream journal as a plan.
  const dreamRun = thread.id.startsWith("fork:dream:")
    ? projection.runs.find((run) => run.ordinal === 1)?.id
    : undefined;
  return projection.plans.filter(
    (plan): plan is Extract<OrchestrationV2PlanArtifact, { kind: "proposed_plan" }> =>
      plan.kind === "proposed_plan" && plan.status === "active" && plan.runId !== dreamRun,
  );
}

export function inboxDecisions(thread: EnvironmentThreadShell, projection: InboxProjection) {
  const pending = derivePendingThreadRequests(projection);
  const approvals = pending.approvals.filter((approval) => approval.responseCapability === "live");
  const userInputs = pending.userInputs.filter(
    (prompt) => prompt.responseCapability !== "not_resumable",
  );
  const plans = inboxPlans(thread, projection);
  const sourceRequest = thread.source.pendingRuntimeRequest;
  const sourceOnly =
    sourceRequest?.userOnly === true &&
    !approvals.some((item) => item.requestId === sourceRequest.id) &&
    !userInputs.some((item) => item.requestId === sourceRequest.id);
  return { approvals, userInputs, plans, sourceOnly };
}

const inboxThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    get(environmentThreadShells.threadShellsAtom).flatMap((live) => {
      if (live.environmentId !== environmentId || !isInboxThread(live)) return [];
      const ref = scopeThreadRef(environmentId, live.id);
      const thread = get(environmentThreadShells.quietThreadShellAtom(ref));
      if (thread === null) return [];
      if (
        thread.id.startsWith("fork:dream:") &&
        !thread.hasPendingApprovals &&
        !thread.hasPendingUserInput &&
        !thread.source.pendingRuntimeRequest?.userOnly
      ) {
        const projection = get(environmentThreadDetails.quietThreadAtom(ref))?.projection;
        if (!projection || inboxPlans(thread, projection).length === 0) return [];
      }
      return [thread];
    }),
  ).pipe(Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>)),
);

export const conversationGroupsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const groups = new Map<
      ThreadId,
      { owner: EnvironmentThreadShell; threads: EnvironmentThreadShell[] }
    >();
    const shell = (ref: ScopedThreadRef) => get(environmentThreadShells.quietThreadShellAtom(ref));
    for (const thread of get(inboxThreadsAtom(environmentId))) {
      const ancestorRef = findListedAncestorThreadRef(
        scopeThreadRef(environmentId, thread.id),
        shell,
      );
      const ancestor = ancestorRef.environmentId === environmentId ? shell(ancestorRef) : null;
      const owner = ancestor?.projectId === thread.projectId ? ancestor : thread;
      const group = groups.get(owner.id);
      if (group) group.threads.push(thread);
      else groups.set(owner.id, { owner, threads: [thread] });
    }
    return Array.from(groups.values());
  }),
);

export const inboxRequestKeysAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const byThread = new Map<ThreadId, string[]>();
    for (const thread of get(inboxThreadsAtom(environmentId))) {
      const ref = scopeThreadRef(environmentId, thread.id);
      const projection = get(environmentThreadDetails.quietThreadAtom(ref))?.projection;
      if (!projection) continue;
      const items = inboxDecisions(thread, projection);
      byThread.set(
        thread.id,
        [
          ...items.approvals.map(({ requestId }) => `approval:${requestId}`),
          ...items.userInputs.map(({ requestId }) => `question:${requestId}`),
          ...items.plans.map(({ id }) => `plan:${id}`),
          ...(items.sourceOnly ? ["source"] : []),
        ].map((key) => inboxDecisionKey(ref, key)),
      );
    }
    return byThread;
  }),
);

/** Counts visible requests, including hidden worker threads. */
export function useInboxDecisionCount(environmentId: EnvironmentId) {
  const byThread = useAtomValue(inboxRequestKeysAtom(environmentId));
  const queued = useInboxDecisions();
  let count = 0;
  for (const keys of byThread.values()) {
    count += keys.filter((key) => !queued.has(key)).length;
  }
  return count;
}
