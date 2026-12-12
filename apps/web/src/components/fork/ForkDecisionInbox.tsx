import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  type OrchestrationV2PlanArtifact,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  derivePendingThreadRequests,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_LABEL,
  sharedAnswerNotice,
  seedRecommendedSelections,
  seedUserInputDraftAnswers,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { findListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { filesystemEnvironment } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";
import { newMessageId } from "~/lib/utils";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon } from "lucide-react";
import { Atom } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useProjects, useQuietThreadProjection } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useEnvironmentScope } from "../../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { ApprovalText } from "../chat/ApprovalText";
import { PushHooksApprovalDetails } from "../chat/PushHooksApprovalDetails";
import { ComposerPendingApprovalActions } from "../chat/ComposerPendingApprovalActions";
import { ProposedPlanCard } from "../chat/ProposedPlanCard";
import { PLAN_IMPLEMENTATION_PROMPT_PREFIX } from "../../proposedPlan";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

import { InboxDecisionSlots } from "./InboxDecisionSlots";
import { queueInboxDecision, useQueuedInboxDecision } from "./inboxDecisionQueue";

const inboxRequestClass =
  "min-w-0 space-y-3 rounded-xl border border-border bg-card p-4 wrap-anywhere sm:p-5";

const approvalLabels = {
  command: msg("Command approval"),
  "file-change": msg("File change approval"),
  "file-read": msg("File read approval"),
  permission: msg("App permission approval"),
  "mcp-elicitation": msg("App access approval"),
};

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

function inboxDecisions(thread: EnvironmentThreadShell, projection: InboxProjection) {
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
    get(environmentThreadShells.threadRefsAtom).flatMap((ref) => {
      if (ref.environmentId !== environmentId) return [];
      const thread = get(environmentThreadShells.quietThreadShellAtom(ref));
      if (thread === null || !isInboxThread(thread)) return [];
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
  ),
);

const conversationGroupsAtom = Atom.family((environmentId: EnvironmentId) =>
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

const decisionCountAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    let count = 0;
    for (const thread of get(inboxThreadsAtom(environmentId))) {
      const ref = scopeThreadRef(environmentId, thread.id);
      const projection = get(environmentThreadDetails.quietThreadAtom(ref))?.projection;
      if (projection === undefined) continue;
      const items = inboxDecisions(thread, projection);
      count +=
        items.approvals.length +
        items.userInputs.length +
        items.plans.length +
        Number(items.sourceOnly);
    }
    return count;
  }),
);

/** Counts the same requests that the Inbox renders, including hidden worker threads. */
export function useInboxDecisionCount(environmentId: EnvironmentId) {
  return useAtomValue(decisionCountAtom(environmentId));
}

export function ForkDecisionInbox({
  environmentId,
  projectId,
  emptyState,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  emptyState?: ReactNode;
}) {
  const projects = useProjects();
  const groups = useAtomValue(conversationGroupsAtom(environmentId));
  const candidates =
    projectId === null ? groups : groups.filter(({ owner }) => owner.projectId === projectId);
  const [hasShownDecisions, setHasShownDecisions] = useState(candidates.length > 0);
  if (candidates.length > 0 && !hasShownDecisions) setHasShownDecisions(true);
  return (
    <div className="relative outline-none" data-inbox-decisions tabIndex={-1}>
      <div className="space-y-5">
        <InboxDecisionSlots
          entries={candidates.map(({ owner, threads }) => {
            const project = projects.find(
              (entry) => entry.id === owner.projectId && entry.environmentId === environmentId,
            );
            return [
              owner.id,
              <InboxConversation
                key={owner.id}
                owner={owner}
                threads={threads}
                projectName={project?.title}
                workspaceRoot={project?.workspaceRoot}
              />,
            ];
          })}
        />
      </div>
      {candidates.length === 0 && (
        <div
          className={hasShownDecisions ? "pointer-events-none absolute inset-0 m-0" : undefined}
          role="status"
        >
          <div className="sticky top-0">
            {emptyState ?? (
              <p className="text-sm text-muted-foreground">
                <T>No decisions need your attention.</T>
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function InboxConversation({
  owner,
  threads,
  projectName,
  workspaceRoot,
}: {
  owner: EnvironmentThreadShell;
  threads: EnvironmentThreadShell[];
  projectName: string | undefined;
  workspaceRoot: string | undefined;
}) {
  const [grouped] = useState(() => threads.some((thread) => thread.id !== owner.id));

  return (
    <div className="space-y-3">
      {grouped && (
        <h2 className="px-1 text-sm font-semibold [overflow-wrap:anywhere]">
          {projectName && projectName !== owner.title
            ? `${projectName} · ${owner.title}`
            : owner.title}
        </h2>
      )}
      <InboxDecisionSlots
        entries={threads.map((thread) => [
          thread.id,
          <InboxThread
            key={thread.id}
            thread={thread}
            projectName={grouped ? undefined : projectName}
            workspaceRoot={workspaceRoot}
          />,
        ])}
      />
    </div>
  );
}

function InboxThread({
  thread,
  projectName,
  workspaceRoot,
}: {
  thread: EnvironmentThreadShell;
  projectName: string | undefined;
  workspaceRoot: string | undefined;
}) {
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const canReadFiles = useEnvironmentScope(thread.environmentId, AuthFilesystemReadScope);
  const pr = resolveThreadCurrentPullRequestLink(thread.pullRequests) ?? thread.branchPullRequest;
  const folder = useEnvironmentQuery(
    canReadFiles && thread.worktreePath
      ? filesystemEnvironment.taskFolder({
          environmentId: thread.environmentId,
          input: { worktreePath: thread.worktreePath },
        })
      : null,
  );
  const openPr = useOpenPrLink(threadRef);
  const decisions = projection && inboxDecisions(thread, projection);
  const hasApprovals = (decisions?.approvals.length ?? 0) > 0;
  const [groupedApprovals, setGroupedApprovals] = useState(hasApprovals);
  if (hasApprovals && !groupedApprovals) setGroupedApprovals(true);
  const repositories = folder.data?.taskFolder?.repositories ?? [];
  if (projection === undefined || decisions === undefined) {
    return (
      <p className="py-3 text-sm text-muted-foreground" role="status">
        <T>
          Loading request from <Var>{thread.title}</Var>…
        </T>
      </p>
    );
  }
  const { approvals, userInputs, plans, sourceOnly } = decisions;
  const questionContext = (requestId: string) => {
    const runId = projection.turnItems.findLast(
      (item) => item.type === "user_input_request" && item.requestId === requestId,
    )?.runId;
    const messageId = projection.runs.find((run) => run.id === runId)?.userMessageId;
    const text = projection.messages
      .find(
        (message) => message.id === messageId && message.role === "user" && !message.workflowScript,
      )
      ?.text.trim()
      .replace(/\s+/g, " ");
    return text && text.length > 180 ? text.slice(0, 177).trimEnd() + "…" : text;
  };
  const sourceTitle =
    projectName && projectName !== thread.title ? `${projectName} · ${thread.title}` : thread.title;
  const origin = (
    target: { question?: string; item?: string; plan?: string },
    itemOnly = false,
  ) => (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <Link
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(threadRef)}
        hash={new URLSearchParams(
          Object.entries(target).flatMap(([kind, id]) => (id ? [[`inbox-${kind}`, id]] : [])),
        ).toString()}
        hashScrollIntoView={false}
        className="inline-flex min-h-7 min-w-0 items-center gap-1 rounded-sm font-medium text-foreground underline decoration-muted-foreground/60 underline-offset-4 hover:decoration-current focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11"
      >
        <span>{itemOnly ? <T>View request</T> : sourceTitle}</span>
        <ArrowUpRightIcon aria-hidden className="size-3 shrink-0" />
      </Link>
      {!itemOnly && repositories.length > 0 && (
        <span>{repositories.map((repo) => repo.name).join(", ")}</span>
      )}
      {!itemOnly && pr && /^https?:\/\//i.test(pr.url) && (
        <a
          href={pr.url}
          target="_blank"
          rel="noreferrer"
          onClick={(event) => openPr(event, pr.url)}
          className="inline-flex items-center underline decoration-muted-foreground/40 underline-offset-2 hover:text-foreground pointer-coarse:min-h-11"
        >
          {`${pr.repository}#${pr.number}`}
        </a>
      )}
    </div>
  );
  return (
    <div className="space-y-2.5">
      {groupedApprovals && (
        <header className="border-b border-border px-1 pb-2">
          {origin({})}
          {(thread.worktreePath ?? workspaceRoot) && (
            <p className="text-xs text-muted-foreground wrap-anywhere">
              <T>Workspace</T>{" "}
              <span className="font-mono">{thread.worktreePath ?? workspaceRoot}</span>
            </p>
          )}
        </header>
      )}
      <InboxDecisionSlots
        entries={[
          ...(sourceOnly
            ? [
                [
                  "source",
                  <section key="source" className={inboxRequestClass}>
                    {origin({ item: thread.source.pendingRuntimeRequest?.id ?? "" })}
                    <p className="text-sm">
                      <T>Open the thread to respond to this request.</T>
                    </p>
                  </section>,
                ] as const,
              ]
            : []),
          ...approvals.map(
            (approval) =>
              [
                `approval:${approval.requestId}`,
                <InboxApproval
                  key={approval.requestId}
                  origin={origin(
                    {
                      item:
                        projection.turnItems.findLast(
                          (item) =>
                            item.type === "approval_request" &&
                            item.requestId === approval.requestId,
                        )?.id ?? "",
                    },
                    groupedApprovals,
                  )}
                  threadRef={threadRef}
                  threadTitle={thread.title}
                  approval={approval}
                />,
              ] as const,
          ),
          ...userInputs.map(
            (prompt) =>
              [
                `question:${prompt.requestId}`,
                <InboxQuestion
                  key={prompt.requestId}
                  origin={origin({ question: prompt.requestId })}
                  threadRef={threadRef}
                  threadTitle={thread.title}
                  context={questionContext(prompt.requestId)}
                  prompt={prompt}
                />,
              ] as const,
          ),
          ...plans.map(
            (plan) =>
              [
                `plan:${plan.id}`,
                <InboxPlan
                  key={plan.id}
                  plan={plan}
                  markdown={
                    projection.turnItems.flatMap((item) =>
                      item.type === "proposed_plan" && item.planId === plan.id
                        ? [item.markdown]
                        : [],
                    )[0] ?? plan.markdown
                  }
                  thread={thread}
                  threadRef={threadRef}
                  origin={origin({ plan: plan.id })}
                />,
              ] as const,
          ),
        ]}
      />
    </div>
  );
}

function useInboxDecision(threadRef: ScopedThreadRef, requestKey: string, description: string) {
  const key = JSON.stringify([threadRef.environmentId, threadRef.threadId, requestKey]);
  const decision = useQueuedInboxDecision(key);
  const slot = useRef<HTMLDivElement>(null);
  const messages = useMessages();
  const gt = useGT();

  function submit(
    action: string,
    failureMessage: string,
    respond: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) {
    if (decision) return;
    const focused = document.activeElement;
    if (slot.current?.contains(focused)) slot.current.focus({ preventScroll: true });
    const unknownOutcome = gt`Delivery could not be confirmed. Check the conversation before retrying.`;
    queueInboxDecision({
      key,
      description: `${action} · ${description}`,
      failureMessage,
      restoreFocus: () => {
        const card = slot.current;
        const active = document.activeElement;
        if (
          card &&
          focused instanceof HTMLElement &&
          (card.contains(active) ||
            active === card.closest("[data-inbox-decisions]") ||
            active?.closest('[data-slot="toast-viewport"]'))
        ) {
          requestAnimationFrame(() => focused.focus({ preventScroll: true }));
        }
      },
      beforeCommit: (undoFocused) => {
        const card = slot.current;
        if (undoFocused || card?.contains(document.activeElement)) {
          card?.closest<HTMLElement>("[data-inbox-decisions]")?.focus({ preventScroll: true });
        }
      },
      commit: async () => {
        const result = await respond();
        if (isAtomCommandOutcomeUnknown(result)) return unknownOutcome;
        return result._tag === "Success"
          ? null
          : (thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? failureMessage);
      },
    });
  }

  return { decision, slot, submit };
}

function InboxDecisionCard({
  state,
  children,
}: {
  state: ReturnType<typeof useInboxDecision>;
  children: ReactNode;
}) {
  const gt = useGT();
  const { decision, slot } = state;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep a focus target when a confirmed request leaves the projection
  useLayoutEffect(() => {
    const card = slot.current;
    const inbox = card?.closest<HTMLElement>("[data-inbox-decisions]");
    return () => {
      if (card?.contains(document.activeElement)) inbox?.focus({ preventScroll: true });
    };
  }, [slot]);
  return (
    <div
      ref={slot}
      tabIndex={-1}
      role="group"
      aria-label={gt`Inbox decision`}
      className="relative flow-root rounded-xl data-[pending]:bg-card data-[pending]:ring-1 data-[pending]:ring-inset data-[pending]:ring-border focus-visible:outline-2 focus-visible:outline-ring"
      data-pending={decision ? "" : undefined}
    >
      <div
        aria-hidden={decision !== undefined || undefined}
        inert={decision !== undefined}
        className={decision ? "pointer-events-none opacity-35" : undefined}
      >
        {children}
      </div>
      {decision && (
        <div className="absolute inset-x-0 bottom-0 flex min-w-0 items-center gap-3 rounded-b-xl border-t border-border bg-card p-4 text-sm text-muted-foreground sm:p-5">
          <div role="status" className="min-w-0 flex-1">
            <p className="truncate font-medium text-foreground">{decision.description}</p>
            {decision.phase === "queued"
              ? gt`Decision queued. Reloading before it sends cancels it.`
              : decision.phase === "sending"
                ? gt`Sending decision…`
                : gt`Decision sent`}
          </div>
          {decision.phase === "queued" && (
            <Button size="xl" variant="outline" onClick={decision.undo}>
              <T>Undo</T>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function InboxPlan({
  plan,
  markdown,
  thread,
  threadRef,
  origin,
}: {
  plan: Extract<OrchestrationV2PlanArtifact, { kind: "proposed_plan" }>;
  markdown: string;
  thread: EnvironmentThreadShell;
  threadRef: ScopedThreadRef;
  origin: ReactNode;
}) {
  const canRespond = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [requestingChanges, setRequestingChanges] = useState(false);
  const [changes, setChanges] = useState("");
  const changesField = useRef<HTMLTextAreaElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focus the newly opened plan editor
  useLayoutEffect(() => {
    const field = changesField.current;
    if (!requestingChanges || !field) return;
    field.closest("form")?.scrollIntoView({ block: "nearest", behavior: "instant" });
    field.focus({ preventScroll: true });
  }, [requestingChanges]);
  const gt = useGT();
  const state = useInboxDecision(threadRef, `plan:${plan.id}`, thread.title);

  function respond(implement: boolean) {
    if (!canRespond || (!implement && changes.trim() === "")) return;
    state.submit(
      implement ? gt`Implement plan` : gt`Send changes`,
      gt`Failed to submit plan response.`,
      () =>
        startTurn({
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            message: {
              messageId: newMessageId(),
              role: "user",
              text: implement ? PLAN_IMPLEMENTATION_PROMPT_PREFIX + markdown : changes.trim(),
              attachments: [],
            },
            modelSelection: thread.modelSelection,
            interactionMode: implement ? "default" : "plan",
            runtimeMode: thread.runtimeMode,
            sourceProposedPlan: { threadId: threadRef.threadId, planId: plan.id },
          },
        }),
    );
  }

  return (
    <InboxDecisionCard state={state}>
      <section className={inboxRequestClass}>
        {origin}
        <ProposedPlanCard
          planMarkdown={markdown}
          environmentId={threadRef.environmentId}
          threadRef={threadRef}
          cwd={undefined}
          workspaceRoot={undefined}
          scrollable
        />
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="xl" disabled={!canRespond} onClick={() => respond(true)}>
            <T>Implement plan</T>
          </Button>
          <Button
            size="xl"
            variant="outline"
            aria-expanded={requestingChanges}
            disabled={!canRespond}
            onClick={() => setRequestingChanges(!requestingChanges)}
          >
            {gt`Request changes`}
          </Button>
        </div>
        {requestingChanges && (
          <form
            className="space-y-3 border-t border-border pt-3"
            onSubmit={(event) => {
              event.preventDefault();
              respond(false);
            }}
          >
            <Textarea
              ref={changesField}
              aria-label={gt`Plan changes`}
              value={changes}
              onChange={(event) => setChanges(event.target.value)}
              className="[&>textarea]:h-20 [&>textarea]:resize-none"
            />
            <div className="flex justify-end">
              <Button type="submit" size="xl" disabled={!canRespond || changes.trim() === ""}>
                {gt`Send changes`}
              </Button>
            </div>
          </form>
        )}
      </section>
    </InboxDecisionCard>
  );
}

function InboxApproval({
  threadRef,
  approval,
  threadTitle,
  origin,
}: {
  threadRef: ScopedThreadRef;
  approval: ThreadPendingApproval;
  threadTitle: string;
  origin: ReactNode;
}) {
  const canRespond = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const answer = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const live = approval.responseCapability === "live";
  const m = useMessages();
  const gt = useGT();
  const detail = approval.detail?.trim().replace(/\s+/g, " ").slice(0, 120);
  const label = m(
    approval.pushHooks ? PUSH_HOOKS_APPROVAL_LABEL : approvalLabels[approval.requestKind],
  );
  const state = useInboxDecision(
    threadRef,
    `approval:${approval.requestId}`,
    detail ? `${threadTitle} · ${detail}` : threadTitle,
  );
  return (
    <InboxDecisionCard state={state}>
      <section className={inboxRequestClass}>
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h3 className="text-sm font-semibold">{label}</h3>
          {origin}
        </div>
        {approval.pushHooks ? (
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        ) : approval.detail ? (
          <ApprovalText
            text={approval.detail}
            label={label}
            className="rounded-md border border-border bg-background px-3 py-2"
          />
        ) : null}
        {approval.appName && <p className="text-xs text-muted-foreground">{approval.appName}</p>}
        {approval.reason && <p className="text-xs text-muted-foreground">{approval.reason}</p>}
        {approval.fullAccessOverride && (
          <p className="text-xs text-muted-foreground">
            {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
          </p>
        )}
        {!live && (
          <p className="text-xs text-muted-foreground">
            <T>This request can no longer be answered here.</T>
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11">
          <ComposerPendingApprovalActions
            requestId={approval.requestId}
            isResponding={false}
            canRespond={live}
            disabled={!canRespond}
            options={approval.options}
            onRespondToApproval={async (requestId, decision, label) => {
              if (!canRespond || !live) return;
              state.submit(label, gt`Failed to submit approval decision.`, () =>
                answer({
                  environmentId: threadRef.environmentId,
                  input: { threadId: threadRef.threadId, requestId, decision },
                }),
              );
            }}
          />
        </div>
      </section>
    </InboxDecisionCard>
  );
}

function InboxQuestion({
  threadRef,
  prompt,
  threadTitle,
  origin,
  context,
}: {
  threadRef: ScopedThreadRef;
  prompt: ThreadPendingUserInput;
  threadTitle: string;
  origin: ReactNode;
  context: string | undefined;
}) {
  const canRespond = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const reply = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    seedRecommendedSelections(prompt.questions, seedUserInputDraftAnswers(prompt.questions, {})),
  );
  const gt = useGT();
  const m = useMessages();
  const answers = buildPendingUserInputAnswers(prompt.questions, drafts);
  const audience = sharedAnswerNotice(prompt, m);
  const live = prompt.responseCapability !== "not_resumable";
  const question = prompt.questions[0]?.question.trim().replace(/\s+/g, " ").slice(0, 120);
  const state = useInboxDecision(
    threadRef,
    `question:${prompt.requestId}`,
    question ? `${threadTitle} · ${question}` : threadTitle,
  );
  return (
    <InboxDecisionCard state={state}>
      <form
        className={inboxRequestClass}
        onSubmit={(event) => {
          event.preventDefault();
          if (!canRespond || !live || answers === null) return;
          state.submit(gt`Send answer`, gt`Failed to submit user input.`, () =>
            reply({
              environmentId: threadRef.environmentId,
              input: { threadId: threadRef.threadId, requestId: prompt.requestId, answers },
            }),
          );
        }}
      >
        {origin}
        {context && <p className="text-sm leading-relaxed text-muted-foreground">{context}</p>}
        {prompt.questions.map((question) => {
          const draft = drafts[question.id];
          return (
            <fieldset
              key={question.id}
              disabled={!canRespond || !live}
              className="min-w-0 space-y-2"
            >
              <legend className="mb-2 w-full whitespace-pre-wrap text-base leading-snug font-semibold">
                {question.question}
              </legend>
              {question.options.map((option) => {
                const value = option.value ?? option.label;
                return (
                  <label
                    key={value}
                    className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-2.5 text-sm has-checked:border-primary/45 has-checked:bg-primary/8 has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-ring has-disabled:cursor-default has-disabled:opacity-65 not-has-disabled:hover:bg-accent/50"
                  >
                    <input
                      className="mt-0.5 size-4 shrink-0 accent-primary focus-visible:outline-none"
                      type={question.multiSelect ? "checkbox" : "radio"}
                      name={`${prompt.requestId}-${question.id}`}
                      checked={isPendingUserInputOptionSelected(question, draft, value)}
                      onChange={() =>
                        setDrafts((current) => ({
                          ...current,
                          [question.id]: togglePendingUserInputOptionSelection(
                            question,
                            current[question.id],
                            value,
                          ),
                        }))
                      }
                    />
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 font-medium">
                        <span>{option.label}</span>
                        {option.recommended && (
                          <span className="text-xs text-muted-foreground">{gt`Recommended`}</span>
                        )}
                      </span>
                      {option.description && option.description.trim() !== option.label.trim() && (
                        <span className="block text-muted-foreground">{option.description}</span>
                      )}
                      {option.preview && (
                        <span className="block whitespace-pre-wrap text-muted-foreground">
                          {option.preview}
                        </span>
                      )}
                    </span>
                  </label>
                );
              })}
              {question.allowCustomAnswer !== false && (
                <Textarea
                  className="[&>textarea]:h-20 [&>textarea]:resize-none"
                  aria-label={question.question}
                  placeholder={gt`Type an answer`}
                  value={draft?.customAnswer ?? ""}
                  onChange={(event) => {
                    const customAnswer = event.target.value;
                    setDrafts((current) => ({ ...current, [question.id]: { customAnswer } }));
                  }}
                />
              )}
            </fieldset>
          );
        })}
        {live ? (
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 border-t border-border pt-4">
            {audience && <p className="text-xs text-muted-foreground">{audience}</p>}
            <div className="ms-auto">
              <Button type="submit" size="xl" disabled={!canRespond || answers === null}>
                <T>Send answer</T>
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            <T>This request can no longer be answered here.</T>
          </p>
        )}
      </form>
    </InboxDecisionCard>
  );
}
