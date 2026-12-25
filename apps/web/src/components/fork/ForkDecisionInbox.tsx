import { type OrchestrationV2PlanArtifact } from "@t3tools/contracts/orchestrationV2";
import { isForkMainCoordinatorThreadId } from "@t3tools/contracts/forkCoordinator";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { type EnvironmentId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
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
  PUSH_HOOKS_APPROVAL_LABEL,
  sharedAnswerNotice,
  seedRecommendedSelections,
  seedUserInputDraftAnswers,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { findListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { filesystemEnvironment } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";
import { newMessageId } from "~/lib/utils";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon } from "lucide-react";
import * as Atom from "effect/reactivity/Atom";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useProjects, useQuietThreadProjection } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { forkMemory } from "../../state/forkMemory";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useEnvironmentScope } from "../../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { ApprovalRequestDetails } from "../chat/ApprovalRequestDetails";
import { ComposerPendingApprovalActions } from "../chat/ComposerPendingApprovalActions";
import { ProposedPlanCard } from "../chat/ProposedPlanCard";
import { PLAN_IMPLEMENTATION_PROMPT_PREFIX } from "../../proposedPlan";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

import {
  inboxApprovalKey,
  inboxDecisionKey,
  inboxDeliveryError,
  queueInboxDecision,
  useInboxDecisions,
} from "./inboxDecisionQueue";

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

const inboxRequestKeysAtom = Atom.family((environmentId: EnvironmentId) =>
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
  const byThread = useAtomValue(inboxRequestKeysAtom(environmentId));
  const queued = useInboxDecisions();
  const hasVisibleRequests = (thread: EnvironmentThreadShell) =>
    byThread.get(thread.id)?.some((key) => !queued.has(key)) ?? true;
  const empty = !candidates.some(({ threads }) => threads.some(hasVisibleRequests));
  return (
    <div className="flex flex-col gap-3 outline-none" data-inbox-decisions tabIndex={-1}>
      {candidates.map(({ owner, threads }) => {
        const project = projects.find(
          (entry) => entry.id === owner.projectId && entry.environmentId === environmentId,
        );
        return (
          <InboxConversation
            key={owner.id}
            owner={owner}
            threads={threads}
            firstVisibleThreadId={threads.find(hasVisibleRequests)?.id}
            projectName={project?.title}
            workspaceRoot={project?.workspaceRoot}
          />
        );
      })}
      {empty && (
        <div role="status">
          {emptyState ?? (
            <p className="text-sm text-muted-foreground">
              <T>No decisions need your attention.</T>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function InboxConversation({
  owner,
  threads,
  firstVisibleThreadId,
  projectName,
  workspaceRoot,
}: {
  owner: EnvironmentThreadShell;
  threads: EnvironmentThreadShell[];
  firstVisibleThreadId: ThreadId | undefined;
  projectName: string | undefined;
  workspaceRoot: string | undefined;
}) {
  const [grouped] = useState(() => threads.some((thread) => thread.id !== owner.id));
  const gt = useGT();
  const isDream = owner.id.startsWith("fork:dream:");
  const environment = useEnvironment(isDream ? owner.environmentId : null);
  const canReadReview = useAtomValue(forkMemory.dreamReview.permissionAtom(owner.environmentId));
  const reviewQuery = useEnvironmentQuery(
    isDream && environment?.serverConfig?.environment.capabilities.forkDreamReviews && canReadReview
      ? forkMemory.dreamReview.query(
          { environmentId: owner.environmentId, input: { threadId: owner.id } },
          "conversation",
        )
      : null,
  );
  const review = reviewQuery.isSuccess && !reviewQuery.isPending ? reviewQuery.data : null;
  const showWorkspace = !isDream || (review?.projectId === owner.projectId && !review.main);
  const scopeLabel = showWorkspace ? projectName : review?.main ? gt`Main` : undefined;
  return threads.map((thread) => (
    <InboxThread
      key={thread.id}
      thread={thread}
      groupTitle={
        grouped && firstVisibleThreadId === thread.id
          ? scopeLabel && scopeLabel !== owner.title
            ? `${scopeLabel} · ${owner.title}`
            : owner.title
          : undefined
      }
      sourceScope={grouped ? undefined : scopeLabel}
      showWorkspace={showWorkspace}
      workspaceRoot={workspaceRoot}
      workspaceLabel={scopeLabel}
      mainScope={isForkMainCoordinatorThreadId(owner.id)}
    />
  ));
}

function InboxThread({
  thread,
  groupTitle,
  workspaceLabel,
  mainScope,
  sourceScope,
  workspaceRoot,
  showWorkspace,
}: {
  thread: EnvironmentThreadShell;
  groupTitle: string | undefined;
  workspaceLabel: string | undefined;
  mainScope: boolean;
  sourceScope: string | undefined;
  workspaceRoot: string | undefined;
  showWorkspace: boolean;
}) {
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const canReadFiles = useEnvironmentScope(thread.environmentId, AuthFilesystemReadScope);
  const pr = resolveThreadCurrentPullRequestLink(thread.pullRequests) ?? thread.branchPullRequest;
  const folder = useEnvironmentQuery(
    showWorkspace && canReadFiles && thread.worktreePath
      ? filesystemEnvironment.taskFolder({
          environmentId: thread.environmentId,
          input: { worktreePath: thread.worktreePath },
        })
      : null,
  );
  const openPr = useOpenPrLink(threadRef);
  const decisions = projection && inboxDecisions(thread, projection);
  const queued = useInboxDecisions();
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
    sourceScope && sourceScope !== thread.title ? `${sourceScope} · ${thread.title}` : thread.title;
  const toastTitle =
    workspaceLabel && workspaceLabel !== thread.title
      ? `${thread.title} · ${workspaceLabel}`
      : thread.title;
  const origin = (target: { question?: string; item?: string; plan?: string }) => (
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
        <span>{sourceTitle}</span>
        <ArrowUpRightIcon aria-hidden className="size-3 shrink-0" />
      </Link>
      {repositories.length > 0 && <span>{repositories.map((repo) => repo.name).join(", ")}</span>}
      {pr && /^https?:\/\//i.test(pr.url) && (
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
  const firstApproval = approvals.find(
    ({ requestId }) => !queued.has(inboxApprovalKey(threadRef, requestId)),
  );
  const groupHeading = groupTitle && (
    <h2 className="text-sm font-semibold wrap-anywhere">{groupTitle}</h2>
  );
  const workspace = showWorkspace ? (thread.worktreePath ?? workspaceRoot) : undefined;

  return (
    <>
      {!firstApproval && groupHeading}
      {approvals.map((approval) => (
        <InboxApproval
          key={approval.requestId}
          context={
            <>
              {approval === firstApproval && groupHeading}
              {origin({
                item:
                  projection.turnItems.findLast(
                    (item) =>
                      item.type === "approval_request" && item.requestId === approval.requestId,
                  )?.id ?? "",
              })}
              {mainScope ? (
                <p className="truncate text-xs text-muted-foreground">
                  <T>Main coordinator</T>
                </p>
              ) : groupTitle && workspaceLabel ? (
                <p className="truncate text-xs text-muted-foreground">{workspaceLabel}</p>
              ) : null}
            </>
          }
          threadRef={threadRef}
          threadTitle={toastTitle}
          workspace={workspace}
          approval={approval}
        />
      ))}
      {sourceOnly && (
        <section className={inboxRequestClass}>
          {origin({ item: thread.source.pendingRuntimeRequest?.id ?? "" })}
          <p className="text-sm">
            <T>Open the thread to respond to this request.</T>
          </p>
        </section>
      )}
      {userInputs.map((prompt) => (
        <InboxQuestion
          key={prompt.requestId}
          origin={origin({ question: prompt.requestId })}
          threadRef={threadRef}
          threadTitle={toastTitle}
          context={questionContext(prompt.requestId)}
          prompt={prompt}
        />
      ))}
      {plans.map((plan) => (
        <InboxPlan
          key={plan.id}
          plan={plan}
          toastTitle={toastTitle}
          markdown={
            projection.turnItems.flatMap((item) =>
              item.type === "proposed_plan" && item.planId === plan.id ? [item.markdown] : [],
            )[0] ?? plan.markdown
          }
          thread={thread}
          threadRef={threadRef}
          origin={origin({ plan: plan.id })}
        />
      ))}
    </>
  );
}

function useInboxDecision(
  threadRef: ScopedThreadRef,
  requestKey: string,
  description: string,
  detail?: string,
) {
  const key = inboxDecisionKey(threadRef, requestKey);
  const m = useMessages();
  const decision = useInboxDecisions().get(key);
  const slot = useRef<HTMLDivElement>(null);

  function submit(
    action: string,
    failureMessage: string,
    respond: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) {
    if (decision) return;
    const card = slot.current;
    const inbox = card?.closest<HTMLElement>("[data-inbox-decisions]");
    const focused = document.activeElement;
    const controls = "button, input, textarea, a";
    const controlIndex =
      card && focused ? [...card.querySelectorAll(controls)].indexOf(focused) : -1;
    if (card && inbox && card.contains(focused)) {
      const cards = [...inbox.querySelectorAll<HTMLElement>("[data-inbox-decision]")];
      (cards[cards.indexOf(card) + 1] ?? inbox).focus({ preventScroll: true });
    }
    queueInboxDecision({
      key,
      action,
      description,
      detail,
      failureMessage,
      restoreFocus: () => {
        const active = document.activeElement;
        if (
          active === inbox ||
          active?.matches("[data-inbox-decision]") ||
          active?.closest("[data-inbox-decision-toasts]")
        ) {
          requestAnimationFrame(() => {
            if (document.activeElement !== active && document.activeElement !== document.body)
              return;
            const restored = slot.current;
            const control = restored?.querySelectorAll<HTMLElement>(controls)[controlIndex];
            (control ?? restored)?.focus({ preventScroll: true });
          });
        }
      },
      commit: async () => inboxDeliveryError(await respond(), failureMessage, m),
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep a focus target when a request leaves the projection
  useLayoutEffect(() => {
    if (decision) return;
    const card = slot.current;
    const inbox = card?.closest<HTMLElement>("[data-inbox-decisions]");
    return () => {
      if (card?.contains(document.activeElement)) inbox?.focus({ preventScroll: true });
    };
  }, [decision, slot]);
  if (decision) return null;
  return (
    <div
      ref={slot}
      tabIndex={-1}
      role="group"
      data-inbox-decision
      aria-label={gt`Inbox decision`}
      className="min-w-0 rounded-xl focus-visible:outline-2 focus-visible:outline-ring"
    >
      {children}
    </div>
  );
}

function InboxPlan({
  plan,
  toastTitle,
  markdown,
  thread,
  threadRef,
  origin,
}: {
  plan: Extract<OrchestrationV2PlanArtifact, { kind: "proposed_plan" }>;
  toastTitle: string;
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
  const state = useInboxDecision(threadRef, `plan:${plan.id}`, toastTitle);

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
  context,
  workspace,
}: {
  threadRef: ScopedThreadRef;
  approval: ThreadPendingApproval;
  workspace: string | undefined;
  threadTitle: string;
  context: ReactNode;
}) {
  const canRespond = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const answer = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const live = approval.responseCapability === "live";
  const m = useMessages();
  const gt = useGT();
  const detail = approval.mcpTool ?? approval.appName;
  const label = m(
    approval.pushHooks ? PUSH_HOOKS_APPROVAL_LABEL : approvalLabels[approval.requestKind],
  );
  const state = useInboxDecision(threadRef, `approval:${approval.requestId}`, threadTitle, detail);
  return (
    <InboxDecisionCard state={state}>
      <section className={inboxRequestClass}>
        <div className="flex items-start justify-between gap-2">
          <h3 className="min-w-0 self-center text-sm font-semibold">{label}</h3>
          <div className="flex max-w-[75%] shrink-0 flex-wrap justify-end gap-2 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11">
            <ComposerPendingApprovalActions
              environmentId={threadRef.environmentId}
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
        </div>
        <div className="min-w-0 space-y-1">{context}</div>
        <ApprovalRequestDetails
          approval={approval}
          label={label}
          workspace={workspace}
          environmentId={threadRef.environmentId}
        />
        {!live && (
          <p className="text-xs text-muted-foreground">
            <T>This request can no longer be answered here.</T>
          </p>
        )}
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
  const state = useInboxDecision(threadRef, `question:${prompt.requestId}`, threadTitle, question);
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
