import { type ForkProjectHandoffProgress } from "@t3tools/contracts/rpc";
import {
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  isOrchestrationV2WorkActive,
  orchestrationV2SubagentDisplayStatus,
} from "@t3tools/contracts/orchestrationV2";
import {
  ForkCoordinatorError,
  isForkMainCoordinatorThreadId,
  isForkProjectHandoffThreadId,
  isForkProjectHandoffWorkerThreadId,
  forkCoordinatorProjectId,
  forkProjectReturnMessageId,
  forkProjectBlockerMessageId,
} from "@t3tools/contracts/forkCoordinator";
import {
  CommandId,
  EventId,
  MessageId,
  type EnvironmentId,
  type PlanId,
  type RunId,
  type ProviderThreadId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  createAssistantTextSelector,
  findAssistantCitationText,
  formatAssistantCitationHref,
} from "@t3tools/shared/assistantCitations";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { formatThreadLink, hasThreadLinks, threadLinkRefs } from "@t3tools/shared/threadLinks";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as CommandReceipts from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import {
  ThreadManagementService,
  type ThreadManagementProviderInstanceDisabledError,
  isTerminalRunStatus,
} from "../orchestration-v2/ThreadManagementService.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import {
  assessProjectReport,
  correctionTitle,
  digestLine,
  expectsProjectEdits,
  isProjectReport,
} from "./projectHandoffOutcomes.ts";
import { earlierHandoffWorkersNote, projectHandoffWakeParent } from "./projectHandoffReturn.ts";

interface Handoff {
  readonly run_id: RunId;
  readonly source_thread_id: ThreadId;
  readonly project_thread_id: ThreadId;
  readonly environment_id: EnvironmentId;
}

function projectReturnForRun(
  report: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems" | "providerTurns">,
  run: OrchestrationV2Run,
) {
  const replies = report.turnItems.filter((item) => item.type === "assistant_message");
  const answers = replies.filter(
    (item) =>
      item.runId === run.id &&
      item.status === "completed" &&
      !item.streaming &&
      item.delivery !== "async" &&
      item.text.trim().length > 0,
  );
  const confirmed = answers.filter((item) => !item.completedByTurnFlush);
  const finals = confirmed.filter((item) => item.phase === "final_answer");
  // Older records lack the flush marker. The draft can have a later ordinal
  // than the answer that replaced it, so use start time for tagged finals.
  const answer =
    finals
      .filter((item) => item.completedByTurnFlush === false)
      .toSorted((a, b) => b.ordinal - a.ordinal)[0] ??
    finals.toSorted(
      (left, right) =>
        (right.startedAt === null ? 0 : DateTime.toEpochMillis(right.startedAt)) -
          (left.startedAt === null ? 0 : DateTime.toEpochMillis(left.startedAt)) ||
        right.ordinal - left.ordinal,
    )[0] ??
    confirmed
      .filter((item) => item.phase === undefined)
      .toSorted((a, b) => b.ordinal - a.ordinal)[0] ??
    answers
      .filter((item) => item.completedByTurnFlush && item.phase !== "commentary")
      .toSorted((a, b) => b.ordinal - a.ordinal)[0];
  const projectedMessageIds = new Set(replies.map((item) => item.messageId));
  const result = subagentResultForRun(
    {
      ...report,
      messages:
        answer === undefined
          ? report.messages.filter(
              (message) => !message.streaming && !projectedMessageIds.has(message.id),
            )
          : [],
      turnItems: report.turnItems.filter(
        (item) => item.type !== "assistant_message" || item.id === answer?.id,
      ),
    },
    run,
  );
  const reply = answer ?? (result.messageId === null ? undefined : result);
  return {
    reply: reply && { messageId: reply.messageId, text: reply.text },
    // Without replies the result is only the error or stop notice, never the project's prose.
    reason: digestLine(
      subagentResultForRun(
        {
          messages: [],
          providerTurns: [],
          turnItems: report.turnItems.filter((item) => item.type !== "assistant_message"),
        },
        run,
      ).text,
      600,
    ),
    itemIds: [...new Set([answer?.id, result.turnItemId])].filter((id) => id != null),
  };
}

// Inbox shows approvals immediately. Give quick decisions time to resolve before
// waking Main for a blocker that may already be gone.
const approvalGraceMs = 3000;

const pendingDecisions = Effect.fn("ProjectHandoffReturns.pendingDecisions")(function* (
  threadId: ThreadId,
  runIds?: ReadonlyArray<RunId>,
) {
  const engine = yield* OrchestratorV2;
  const scope = runIds === undefined ? {} : { turnItemRunIds: runIds };
  const { runtimeRequests, turnItems: secretRequests } = yield* engine.getThreadRecords(
    threadId,
    ["runtimeRequests", "turnItems"],
    {
      ...scope,
      runtimeRequestStatuses: ["pending"],
      turnItemTypes: ["secret_request"],
      turnItemStatuses: ["waiting"],
    },
  );
  const blockers: Array<{ threadId: ThreadId; key: string; detail: string; notifyAt?: number }> =
    secretRequests.map((item) => ({
      threadId,
      key: item.id,
      detail: "Open the linked thread to supply the requested credential.",
    }));
  if (runtimeRequests.length === 0) return blockers;
  const { turnItems } = yield* engine.getThreadRecords(threadId, ["turnItems"], {
    ...scope,
    turnItemRequestIds: runtimeRequests.map((request) => request.id),
    turnItemTypes: ["approval_request", "user_input_request"],
  });
  for (const item of turnItems) {
    if (item.type !== "user_input_request" && item.type !== "approval_request") continue;
    const detail =
      item.type === "user_input_request"
        ? item.questions.map((question) => question.question).join("\n")
        : (item.prompt ?? item.reason ?? item.title ?? "Open the thread to respond.");
    const request = runtimeRequests.find((r) => r.id === item.requestId);
    if (!request) continue;
    blockers.push({
      threadId,
      key: item.requestId,
      detail,
      ...(item.type === "approval_request"
        ? { notifyAt: DateTime.toEpochMillis(request.createdAt) + approvalGraceMs }
        : {}),
    });
  }
  return blockers;
});

const handoffWork = Effect.fn("ProjectHandoffReturns.handoffWork")(function* (handoff: Handoff) {
  const engine = yield* OrchestratorV2;
  const threadId = handoff.project_thread_id;
  const sql = yield* SqlClient.SqlClient;
  const candidates = yield* sql<{ run_id: RunId; provider_thread_id: ProviderThreadId | null }>`
    SELECT run_id, provider_thread_id FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND ordinal >=
      (SELECT ordinal FROM orchestration_v2_projection_runs WHERE run_id = ${handoff.run_id})
  `;
  const candidateIds = candidates.map((r) => r.run_id);
  const projection = yield* engine.getThreadRecords(
    threadId,
    ["runs", "messages", "subagents", "providerThreads"],
    {
      messageRoles: ["user"],
      runIds: candidateIds,
      messageRunIds: candidateIds,
      subagentRunIds: candidateIds,
      providerThreadIds: candidates.flatMap((r) => r.provider_thread_id ?? []),
    },
  );
  const plans = yield* sql<{ plan_id: PlanId; run_id: RunId; status: string }>`
    SELECT plan.plan_id, plan.run_id, plan.status FROM orchestration_v2_projection_plans AS plan
    JOIN orchestration_v2_projection_runs AS run ON run.run_id = plan.run_id
    WHERE plan.thread_id = ${threadId} AND plan.kind = 'proposed_plan' AND run.ordinal >=
      (SELECT ordinal FROM orchestration_v2_projection_runs WHERE run_id = ${handoff.run_id})
  `;
  const planParents = new Map(plans.map((plan) => [plan.plan_id, plan.run_id]));
  const owned = new Set([handoff.run_id]);
  const taskRuns = new Map(projection.subagents.map((task) => [task.id, task.runId]));
  const wakeParents = new Map(
    projection.messages.map((message) => [
      message.id,
      projectHandoffWakeParent(message, (id) => taskRuns.get(id)),
    ]),
  );
  // A plan response, continuation, or worker wake follows its parent in run order.
  for (const run of projection.runs.toSorted((a, b) => a.ordinal - b.ordinal)) {
    const plan = run.sourcePlanRef;
    const parent =
      run.restartContinuationOfRunId ??
      run.usageLimitContinuationOfRunId ??
      run.manualContinuationOfRunId ??
      (plan?.threadId === threadId ? planParents.get(plan.planId) : undefined) ??
      wakeParents.get(run.userMessageId);
    if (parent !== undefined && owned.has(parent)) owned.add(run.id);
  }
  const runs = projection.runs.filter((run) => owned.has(run.id));
  const answeredPlans = new Set(
    runs.flatMap(({ sourcePlanRef }) =>
      sourcePlanRef?.threadId === threadId ? [sourcePlanRef.planId] : [],
    ),
  );
  const { limitedRunIds } = yield* engine.delegatedWaitState(threadId, projection);
  const run = delegatedTaskResultRun(runs, projection.messages, limitedRunIds);
  if (run === undefined) return;
  const workers = projection.subagents.filter(
    (task) =>
      task.runId !== null &&
      owned.has(task.runId) &&
      task.childThreadId !== null &&
      isForkProjectHandoffWorkerThreadId(task.childThreadId),
  );
  const awaitingPlan = plans.some(
    (plan) =>
      plan.status === "active" && owned.has(plan.run_id) && !answeredPlans.has(plan.plan_id),
  );
  return { run, workers, projection, owned, runs, awaitingPlan, threadId, limitedRunIds };
});

export const projectProgress = Effect.fn("ProjectHandoffReturns.progress")(
  function* (source: ThreadId) {
    if (!isForkMainCoordinatorThreadId(source)) return [];
    const sql = yield* SqlClient.SqlClient;
    // Counts cover every handoff from a Main message that still has one pending.
    const pending = yield* sql<
      Handoff & {
        readonly title: string | null;
        readonly source_message_id: MessageId | null;
        readonly handoffs: number | null;
        readonly delivered_count: number | null;
      }
    >`SELECT handoff.run_id, handoff.source_thread_id, handoff.project_thread_id,
        handoff.environment_id, handoff.title, handoff.source_message_id,
        request.handoffs, request.delivered_count
      FROM fork_project_thread_returns AS handoff
      LEFT JOIN (
        SELECT source_message_id, COUNT(*) AS handoffs, SUM(delivered) AS delivered_count
        FROM fork_project_thread_returns
        WHERE source_thread_id = ${source} AND source_message_id IN (
          SELECT source_message_id FROM fork_project_thread_returns
          WHERE source_thread_id = ${source} AND delivered = 0
        )
        GROUP BY source_message_id
      ) AS request ON request.source_message_id = handoff.source_message_id
      WHERE handoff.source_thread_id = ${source} AND handoff.delivered = 0
      ORDER BY handoff.rowid`;
    if (pending.length === 0) return [];
    // `delivered` is set after the return commits, so a refresh woken by that return can predate it.
    // Filtering the thread here keeps SQLite on the primary key instead of Main's message index.
    const returned = yield* sql<{ readonly message_id: MessageId; readonly thread_id: ThreadId }>`
      SELECT message_id, thread_id FROM orchestration_v2_projection_messages
      WHERE ${sql.in(
        "message_id",
        pending.map((row) => forkProjectReturnMessageId(row.run_id)),
      )}`;
    const delivered = new Set(
      returned.flatMap((row) => (row.thread_id === source ? [row.message_id] : [])),
    );
    const unmarked = new Map<MessageId | null, number>();
    for (const row of pending) {
      if (!delivered.has(forkProjectReturnMessageId(row.run_id))) continue;
      unmarked.set(row.source_message_id, (unmarked.get(row.source_message_id) ?? 0) + 1);
    }
    const progress: Array<ForkProjectHandoffProgress> = [];
    for (const row of pending) {
      if (delivered.has(forkProjectReturnMessageId(row.run_id))) continue;
      const work = yield* handoffWork(row);
      if (!work) continue;
      const handoffs = row.handoffs ?? 0;
      const reportsReceived =
        (row.delivered_count ?? 0) + (unmarked.get(row.source_message_id) ?? 0);
      progress.push({
        runId: row.run_id,
        threadId: row.project_thread_id,
        status: work.awaitingPlan ? "waiting" : work.run.status,
        ...(row.title === null ? {} : { title: row.title }),
        ...(row.source_message_id === null || handoffs < 2
          ? {}
          : { request: { messageId: row.source_message_id, handoffs, reportsReceived } }),
        workers: work.workers.flatMap((task) =>
          task.childThreadId
            ? [
                {
                  threadId: task.childThreadId,
                  title: task.title,
                  status: orchestrationV2SubagentDisplayStatus(task),
                },
              ]
            : [],
        ),
      });
    }
    return progress;
  },
  (effect) =>
    effect.pipe(
      Effect.tapError((cause) => Effect.logWarning("Could not read project progress", cause)),
      Effect.mapError(
        () => new ForkCoordinatorError({ message: "Could not read project progress." }),
      ),
    ),
);

/** A worker can take a later handoff too, so only the runs of this handoff's tasks count for it. */
const workerRunIds = Effect.fn("ProjectHandoffReturns.workerRunIds")(function* (
  workers: ReadonlyArray<OrchestrationV2ThreadProjection["subagents"][number]>,
) {
  const engine = yield* OrchestratorV2;
  const runIds: RunId[] = [];
  for (const threadId of new Set(workers.flatMap((task) => task.childThreadId ?? []))) {
    const child = yield* engine.getThreadRecords(threadId, ["runs", "messages"], {
      messageRoles: ["user"],
    });
    const followUps = new Map(
      child.runs.flatMap(({ delegatedTaskId: id }) =>
        id === undefined ? [] : [[id, new Set(delegatedTaskRuns(child, id))] as const],
      ),
    );
    // The task that created the worker leaves its runs untagged.
    const original = child.runs.filter((run) =>
      [...followUps.values()].every((followUp) => !followUp.has(run)),
    );
    for (const task of workers) {
      if (task.childThreadId !== threadId) continue;
      runIds.push(...[...(followUps.get(task.id) ?? original)].map((run) => run.id));
    }
  }
  return runIds;
});

/**
 * The runs that shared their checkout with another request's edit. A checkpoint compares the whole
 * checkout, so theirs can hold that edit.
 */
const runsBesideOtherEdits = Effect.fn("ProjectHandoffReturns.runsBesideOtherEdits")(function* (
  threadId: ThreadId,
  ownedRunIds: RunId[],
  evidenceRunIds: RunId[],
) {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* OrchestratorV2;
  const root = (thread: string) =>
    sql.literal(`coalesce(json_extract(${thread}.payload_json, '$.worktreePath'), '')`);
  const others = yield* sql<{ run_id: RunId; own_run_id: RunId }>`
    SELECT DISTINCT task.run_id, own.run_id AS own_run_id
    FROM orchestration_v2_projection_subagents AS task
    JOIN orchestration_v2_projection_threads AS worker
      ON worker.thread_id = task.child_thread_id
    JOIN orchestration_v2_projection_runs AS other ON other.thread_id = worker.thread_id
    JOIN orchestration_v2_projection_runs AS own ON ${sql.in("own.run_id", evidenceRunIds)}
    JOIN orchestration_v2_projection_threads AS mine ON mine.thread_id = own.thread_id
    WHERE task.thread_id = ${threadId} AND NOT (${sql.in("task.run_id", ownedRunIds)})
      AND other.thread_id <> own.thread_id AND ${root("worker")} = ${root("mine")}
      AND json_extract(other.payload_json, '$.startedAt')
        < coalesce(json_extract(own.payload_json, '$.completedAt'), '9999')
      AND json_extract(own.payload_json, '$.startedAt')
        < coalesce(json_extract(other.payload_json, '$.completedAt'), '9999')`;
  if (others.length === 0) return [];
  const { runs } = yield* engine.getThreadRecords(threadId, ["runs"], {
    runIds: others.map((other) => other.run_id),
  });
  const edits = new Set(
    runs.flatMap((run) => (expectsProjectEdits(run.outputSchema) ? [run.id] : [])),
  );
  return others.flatMap((other) => (edits.has(other.run_id) ? [other.own_run_id] : []));
});

// Paths only: never load diffs or whole transcripts.
const changedFilesFor = Effect.fn("ProjectHandoffReturns.changedFilesFor")(function* (
  threadId: ThreadId,
  runIds: RunId[],
  workers: Parameters<typeof workerRunIds>[0],
) {
  const sql = yield* SqlClient.SqlClient;
  const workerIds = workers.flatMap((task) => task.childThreadId ?? []);
  const evidenceRunIds = [...runIds, ...(yield* workerRunIds(workers))];
  const shared = yield* runsBesideOtherEdits(threadId, runIds, evidenceRunIds);
  const items = yield* sql<{ file: string | null; root: string | null }>`
    SELECT coalesce(json_extract(th.payload_json, '$.worktreePath'), p.workspace_root) AS root,
      coalesce(json_extract(change.value, '$.path'), json_extract(t.payload_json, '$.fileName')) AS file
    FROM orchestration_v2_projection_turn_items t
    JOIN orchestration_v2_projection_threads th ON th.thread_id = t.thread_id
    JOIN projection_projects p ON p.project_id = th.project_id
    LEFT JOIN json_each(t.payload_json, CASE WHEN t.type = 'checkpoint' THEN '$.files' ELSE '$.changes' END) AS change
      ON true
    WHERE ${sql.in("t.thread_id", [threadId, ...workerIds])}
      AND ${sql.in("t.run_id", evidenceRunIds)}
      AND t.status = 'completed' AND t.type IN ('file_change', 'checkpoint')
      AND NOT (t.type = 'checkpoint' AND ${sql.in("t.run_id", shared)})
      AND json_extract(t.payload_json, '$.toolNonExecutionKind') IS NULL`;
  const files = new Set<string>();
  for (const { file, root } of items) {
    if (!file) continue;
    files.add(file);
    if (root && file.startsWith(root + "/")) files.add(file.slice(root.length + 1));
    else if (root && !file.startsWith("/")) files.add(root + "/" + file);
  }
  return files;
});

interface ReportReply {
  readonly label: string;
  readonly messageId: MessageId | null;
  readonly text: string;
}

/**
 * Opens one assistant reply, which is the project's prose and not its submitted outcomes. The label
 * says which reply it is, outside the link because web shows the quote in place of the link text.
 */
const replyLink = Effect.fn("ProjectHandoffReturns.replyLink")(function* (
  ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  cwd: string | undefined,
  reply: ReportReply,
) {
  // The Markdown pipeline is a large import graph, so it loads with the first report.
  const { searchableMessageSegments } = yield* Effect.promise(
    () => import("@t3tools/shared/threadFindText"),
  );
  const homeDirectory = yield* HostProcess.HomeDirectory;
  // The page looks for the quote in the reply as shown, not in its Markdown. The folders decide
  // which paths show as file names.
  const shown =
    searchableMessageSegments(
      { role: "assistant", text: reply.text, streaming: false },
      cwd,
      [],
      undefined,
      undefined,
      homeDirectory,
    )?.join("\n") || reply.text;
  const start = shown.length - shown.trimStart().length;
  const line = (/^.*/.exec(shown.slice(start))?.[0] ?? "").trimEnd();
  const head = line.slice(0, 41);
  const sentence = /^.{0,39}(?:[.!?](?=\s)|[。！？])/.exec(head)?.[0].length;
  const cut = head.length > 40 ? (sentence ?? head.search(/\s+\S*$/)) : head.length;
  const length = cut > 0 ? cut : graphemePrefix(line, 40).length;
  const opening = createAssistantTextSelector(shown, start, start + length);
  if (reply.messageId === null || opening === null) return "";
  // Web prints the words after a quote beside it, so they come along only when it needs them.
  const quote = { ...opening, prefix: "", suffix: "" };
  const href = formatAssistantCitationHref({
    version: 1,
    ...ref,
    messageId: reply.messageId,
    ...(findAssistantCitationText(shown, quote) === null ? opening : quote),
  });
  return `\n\n${reply.label}: [Open](${href})`;
});

const resultFor = Effect.fn("ProjectHandoffReturns.resultFor")(function* (handoff: Handoff) {
  const work = yield* handoffWork(handoff);
  if (!work) return;
  const engine = yield* OrchestratorV2;
  const { run, workers, projection, owned, runs, awaitingPlan, threadId, limitedRunIds } = work;
  const blockers = yield* pendingDecisions(threadId, [...owned]);
  for (const task of workers) {
    if (task.childThreadId !== null && isOrchestrationV2WorkActive(task.status)) {
      blockers.push(...(yield* pendingDecisions(task.childThreadId)));
    }
  }
  if (
    blockers.length > 0 ||
    awaitingPlan ||
    !isTerminalRunStatus(run.status) ||
    (yield* engine.restartContinuationPending(run)) ||
    delegatedTaskAwaitsWork(runs, projection)
  )
    return { blockers };
  const workerIds = [...new Set(workers.flatMap((task) => task.childThreadId ?? []))];
  const messageId = MessageId.make(`message:project-report-check:${handoff.run_id}`);
  const followUp = runs.find((r) => r.userMessageId === messageId);
  const originalRun = followUp
    ? (delegatedTaskResultRun(
        runs.filter((r) => r.ordinal < followUp.ordinal),
        projection.messages,
        limitedRunIds,
      ) ?? run)
    : run;
  const reportRuns = run.id === originalRun.id ? [run] : [originalRun, run];
  const report = yield* engine.getThreadRecords(
    threadId,
    ["messages", "turnItems", "providerTurns"],
    {
      messageRoles: ["assistant"],
      messageRunIds: reportRuns.map(({ id }) => id),
      turnItemRunIds: reportRuns.map(({ id }) => id),
      turnItemTypes: [...SUBAGENT_RESULT_TURN_ITEM_TYPES],
      providerTurnAttemptIds: reportRuns.flatMap(({ activeAttemptId }) => activeAttemptId ?? []),
    },
  );
  const result = projectReturnForRun(report, originalRun);
  const check = run.id === originalRun.id ? undefined : projectReturnForRun(report, run);
  const itemIds = [...new Set([...result.itemIds, ...(check?.itemIds ?? [])])];
  const status = runOutcome(run);
  // A check that submitted and then failed corrects nothing.
  const corrected = check !== undefined && status === "completed" && run.output !== undefined;
  // The run holds the accepted submission. Its tool call can be missing from the thread's activity.
  const outputRunIds = [
    ...(originalRun.output === undefined ? [] : [originalRun.id]),
    ...(corrected ? [run.id] : []),
  ];
  const root = runs.find((candidate) => candidate.id === handoff.run_id);
  const schema = root?.outputSchema;
  if (runOutcome(originalRun) === "completed" && schema && isProjectReport(schema)) {
    const finished = workers.flatMap((task) =>
      task.status === "completed" && task.childThreadId ? [task.childThreadId] : [],
    );
    const report = assessProjectReport(
      schema,
      corrected ? run.output : originalRun.output,
      // A worker that failed after saving a file still changed it.
      yield* changedFilesFor(threadId, [...owned], workers),
      originalRun.output,
    );
    if (report) {
      const instance = yield* (yield* ProviderInstanceRegistry).getInstance(run.providerInstanceId);
      // Only request corrections on adapters that can submit output in the read-only sandbox.
      const ask =
        (instance?.driverKind === "codex" || instance?.driverKind === "claudeAgent") &&
        Object.keys(report.gaps).length > 0 &&
        followUp === undefined &&
        !workers.some((w) => w.status === "cancelled" || w.status === "interrupted");
      const notes: string[] = [];
      if (finished.length < workers.length)
        notes.push(`Workers finished: ${finished.length} of ${workers.length}.`);
      if (check && status !== "completed")
        notes.push(`Evidence check ${status.replace("_", " ")}: ${check.reason}`);
      const submitted = outputRunIds.at(-1);
      // People cannot open a submission from a link, so name its run when no reply repeats it.
      if (!(corrected ? check : result).reply && submitted !== undefined)
        notes.push(
          `The ${corrected ? "correction" : "report"} has no written reply. Main can read what run "${submitted}" submitted.`,
        );
      const replies: ReportReply[] = [];
      if (corrected && check.reply) replies.push({ label: "Correction", ...check.reply });
      if (result.reply)
        replies.push({
          label: corrected
            ? "Reply before the correction"
            : Object.keys(report.gaps).length > 0
              ? "Project reply, not verified"
              : "Full report",
          ...result.reply,
        });
      return {
        summary: report.summary,
        outcome: report.complete ? ("completed" as const) : ("updated" as const),
        detail: [report.digest, ...notes].join("\n\n"),
        workerIds,
        itemIds,
        outputRunIds,
        replies,
        followUp: ask
          ? {
              messageId,
              schema: {
                ...schema,
                title: correctionTitle,
                properties: report.gaps,
                required: Object.keys(report.gaps),
              },
              text: [
                "Check the missing evidence for this handoff once. Submit only the requested corrections with t3_submit_output. Do not repeat actions, change files, start workers, or ask again for a decision. Use existing records only. Preserve other outcomes. Mark missing work incomplete or explain an external blocker. Then end the turn with the corrected report as your reply.",
                "Original handoff: " + root.userMessageId,
                report.detail.slice(0, 4000),
              ].join("\n"),
            }
          : undefined,
      };
    }
  }
  if (status === "completed" && result.itemIds.length === 0) {
    return {
      summary: "Project finished without a report",
      outcome: "failed" as const,
      detail: result.reason,
      workerIds,
      itemIds,
    };
  }
  return {
    summary: `Project handoff ${status.replace("_", " ")}`,
    outcome: status === "completed" || status === "failed" ? status : ("cancelled" as const),
    detail: status === "completed" ? "The project submitted no outcomes." : result.reason,
    workerIds,
    itemIds,
    outputRunIds,
    replies: result.reply
      ? [
          {
            label:
              status === "completed" ? "Project reply, not verified" : "Last reply before it ended",
            ...result.reply,
          },
        ]
      : [],
  };
});

// A disabled Main provider refuses dispatch before its message exists. Commit the same
// receipt and input as a failed run, without creating a provider session or a start effect.
const recordDisabledReturn = Effect.fn("ProjectHandoffReturns.recordDisabledReturn")(function* (
  command: {
    commandId: CommandId;
    threadId: ThreadId;
    messageId: MessageId;
    senderThreadId: ThreadId;
    text: string;
    notification: OrchestrationV2Notification;
  },
  cause: ThreadManagementProviderInstanceDisabledError,
) {
  const { threadId, commandId, messageId, notification } = command;
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  return yield* executor.withLock(
    threadId,
    Effect.gen(function* () {
      const thread = yield* (yield* OrchestratorV2).getThreadShell(threadId);
      if (
        !thread ||
        thread.deletedAt ||
        thread.archivedAt ||
        thread.modelSelection.instanceId !== cause.instanceId
      )
        return false;
      const sql = yield* SqlClient.SqlClient;
      const [next] = yield* sql<{ ordinal: number }>`SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal
      FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}`;
      const ordinal = next!.ordinal;
      const runId = derive.run({ threadId, ordinal });
      const now = yield* DateTime.now;
      const event = { threadId, runId, occurredAt: now, providerInstanceId: cause.instanceId };
      const item = {
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      const { receipt } = yield* (yield* EventSink.EventSinkV2).commitCommand({
        threadId,
        commandId,
        commandType: "message.dispatch",
        acceptedAt: now,
        effects: [],
        events: [
          {
            ...event,
            id: EventId.make(`${commandId}:run`),
            type: "run.created",
            payload: {
              id: runId,
              threadId,
              ordinal,
              providerInstanceId: cause.instanceId,
              modelSelection: thread.modelSelection,
              userMessageId: messageId,
              providerThreadId: null,
              rootNodeId: null,
              activeAttemptId: null,
              status: "failed",
              requestedAt: now,
              startedAt: null,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            ...event,
            id: EventId.make(`${commandId}:message`),
            type: "message.updated",
            payload: {
              threadId,
              runId,
              id: messageId,
              nodeId: null,
              role: "user",
              createdBy: "agent",
              creationSource: "server",
              senderThreadId: command.senderThreadId,
              text: command.text,
              notification,
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            ...event,
            id: EventId.make(`${commandId}:notice`),
            type: "turn-item.updated",
            payload: {
              ...item,
              id: derive.userTurnItem({ messageId }),
              type: "notification",
              ordinal: 1,
              status: "completed",
              title: notification.summary,
              detail: command.text,
              ...notification,
            },
          },
          {
            ...event,
            id: EventId.make(`${commandId}:error`),
            type: "turn-item.updated",
            payload: {
              ...item,
              id: derive.runSignalTurnItem({ runId, signal: "project-provider-disabled" }),
              type: "error",
              ordinal: 2,
              status: "failed",
              title: "Provider disabled for this project",
              failure: makeProviderFailure({
                class: "provider_error",
                code: "project_provider_disabled",
                retryable: true,
                message: `${cause.message} Enable this provider or choose an enabled provider, then retry.`,
              }),
            },
          },
        ],
      });
      return receipt.status === "accepted" && receipt.threadId === threadId;
    }),
  );
});

const postReturn = Effect.fn("ProjectHandoffReturns.postReturn")(function* (
  row: Handoff,
  threadId: ThreadId,
  result: {
    readonly summary: string;
    readonly outcome: OrchestrationV2Notification["outcome"];
    readonly detail: string;
    readonly blockerKey?: string;
    readonly workerIds?: ReadonlyArray<ThreadId>;
    readonly itemIds?: ReadonlyArray<TurnItemId>;
    readonly outputRunIds?: ReadonlyArray<RunId>;
    readonly replies?: ReadonlyArray<ReportReply>;
  },
) {
  const commandId = CommandId.make(
    result.blockerKey === undefined
      ? `project-handoff-return:${row.run_id}`
      : `project-handoff-blocker:${row.run_id}:${threadId}:${result.blockerKey}`,
  );
  const receipt = yield* (yield* CommandReceipts.CommandReceiptStoreV2).getByCommandId(commandId);
  if (
    Option.isSome(receipt) &&
    receipt.value.status === "accepted" &&
    receipt.value.threadId === row.source_thread_id
  )
    return true;
  const threads = yield* ThreadManagementService;
  const linkFor = (id: ThreadId, title?: string) =>
    formatThreadLink({ environmentId: row.environment_id, threadId: id }, title);
  const project = yield* threads.getThreadShell(threadId);
  if (project === null) return false;
  const workerIds = result.workerIds ?? [];
  const linked = new Set(
    workerIds.length > 0 && hasThreadLinks(result.detail)
      ? threadLinkRefs(result.detail, row.environment_id)
          .filter((ref) => ref.environmentId === row.environment_id)
          .map((ref) => ref.threadId)
      : [],
  );
  const links: string[] = [];
  for (const workerId of workerIds) {
    if (linked.has(workerId)) continue;
    const worker = yield* threads.getThreadShell(workerId);
    if (worker !== null) links.push(linkFor(workerId, worker.title));
  }
  const workers = links.length > 0 ? `\n\nWork threads: ${links.join(", ")}` : "";
  const heading = `${result.summary} from ${linkFor(threadId, project.title)}.`;
  const digest = `\n\n${result.detail}${workers}`;
  // `t3_thread_wait` returns a finished run's accepted submission as `output`; `t3_thread_read`
  // returns the project's replies and errors. People get links to the replies instead.
  const inOrder = (ids: ReadonlyArray<string>) => ids.map((id) => `"${id}"`).join(", then ");
  const pointers = [
    ...(result.outputRunIds?.length
      ? [
          `t3_thread_wait with runId ${inOrder(result.outputRunIds)} returns the submitted outcomes.${result.outputRunIds.length > 1 ? " The later run corrects the earlier one." : ""}`,
        ]
      : []),
    ...(result.itemIds?.length
      ? [
          `t3_thread_read with view "activity", maxCharsPerItem 20000 and itemId ${inOrder(result.itemIds)} returns the replies and errors.`,
        ]
      : []),
  ];
  const read =
    pointers.length > 0
      ? `\n\nFull report on demand, with threadId "${threadId}": ${pointers.join(" ")}`
      : "";
  const text = heading + read + digest;
  const sql = yield* SqlClient.SqlClient;
  const [root] = yield* sql<{ path: string }>`
    SELECT workspace_root AS path FROM projection_projects WHERE project_id = ${project.projectId}`;
  const replies = yield* Effect.forEach(result.replies ?? [], (reply) =>
    replyLink(
      { environmentId: row.environment_id, threadId },
      project.worktreePath ?? root?.path,
      reply,
    ),
  );
  const detail = heading + digest + replies.join("");
  const command = {
    type: "message.dispatch",
    commandId,
    threadId: row.source_thread_id,
    messageId:
      result.blockerKey === undefined
        ? forkProjectReturnMessageId(row.run_id)
        : forkProjectBlockerMessageId(row.run_id, threadId, result.blockerKey),
    text,
    notification: {
      source: { kind: "system" },
      outcome: result.outcome,
      summary: result.summary,
      detail,
    },
    senderThreadId: threadId,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
  } as const;
  yield* (yield* OrchestratorV2).awaitRestartContinuations(row.source_thread_id);
  return yield* threads.dispatch(command).pipe(
    Effect.as(true),
    Effect.catchTags({
      ThreadManagementProviderInstanceDisabledError: (cause) =>
        recordDisabledReturn(command, cause),
    }),
  );
});

const deliver = Effect.fn("ProjectHandoffReturns.deliver")(function* (row: Handoff) {
  const threads = yield* ThreadManagementService;
  const source = yield* threads.getThreadShell(row.source_thread_id);
  if (source === null || source.deletedAt !== null || source.archivedAt !== null) return;
  const sql = yield* SqlClient.SqlClient;
  const result = yield* sql.withTransaction(resultFor(row)).pipe(NodeSqliteClient.readOnly);
  if (result === undefined) return;
  if ("blockers" in result) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    for (const blocker of result.blockers) {
      if (blocker.notifyAt !== undefined && blocker.notifyAt > now) continue;
      yield* postReturn(row, blocker.threadId, {
        summary: "Project needs your input",
        outcome: "updated",
        blockerKey: blocker.key,
        detail: blocker.detail,
      });
    }
    return;
  }
  if ("followUp" in result && result.followUp) {
    const { messageId, schema, text } = result.followUp;
    yield* (yield* OrchestratorV2).awaitRestartContinuations(row.project_thread_id);
    const sent = yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`project-report-check:${row.run_id}`),
        threadId: row.project_thread_id,
        messageId,
        text,
        outputSchema: schema,
        notification: {
          source: { kind: "system" },
          sourceRunId: row.run_id,
          outcome: "updated",
          summary: "Check missing project evidence",
          detail: text,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logWarning("Could not request project evidence", {
            runId: row.run_id,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
    if (sent) return;
  }
  if (yield* postReturn(row, row.project_thread_id, result)) {
    yield* sql`UPDATE fork_project_thread_returns SET delivered = 1 WHERE run_id = ${row.run_id}`;
  }
});

// Derived from saved state, so a handoff whose dependency reported just before a restart still starts.
const releaseWaiting = Effect.fn("ProjectHandoffReturns.releaseWaiting")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService;
  const ready = yield* sql<{
    run_id: RunId;
    thread_id: ThreadId;
    environment_id: EnvironmentId;
    earlier_run_id: RunId;
    earlier_thread_id: ThreadId;
  }>`
    SELECT run.run_id, run.thread_id, waiting.environment_id,
      earlier.run_id AS earlier_run_id, earlier.project_thread_id AS earlier_thread_id
    FROM fork_project_thread_returns AS waiting
    JOIN orchestration_v2_projection_runs AS run ON run.run_id = waiting.run_id
    JOIN fork_project_thread_returns AS earlier
      ON earlier.run_id = json_extract(run.payload_json, '$.waitsForHandoffRunId')
    WHERE waiting.delivered = 0 AND run.status = 'queued' AND earlier.delivered = 1`;
  for (const row of ready) {
    yield* earlierHandoffWorkersNote(
      { runId: row.earlier_run_id, threadId: row.earlier_thread_id },
      row.environment_id,
    ).pipe(
      Effect.flatMap((note) =>
        threads.dispatch({
          type: "queued-run.release-wait",
          commandId: CommandId.make(`project-handoff-release:${row.run_id}`),
          threadId: row.thread_id,
          runId: row.run_id,
          note,
        }),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not start a waiting project handoff", {
          runId: row.run_id,
          cause,
        }),
      ),
    );
  }
});

const reconcile = Effect.fn("ProjectHandoffReturns.reconcile")(function* (threadId?: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const pending = yield* sql<Handoff>`SELECT * FROM fork_project_thread_returns WHERE delivered = 0
    ${threadId === undefined ? sql`` : sql`AND project_thread_id = ${threadId}`}`;
  for (const row of pending) {
    yield* deliver(row).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not deliver project handoff", { runId: row.run_id, cause }),
      ),
    );
  }
  yield* releaseWaiting();
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* OrchestratorV2;
    const threads = yield* ThreadManagementService;
    const changed = engine.streamDomainEvents.pipe(
      Stream.filter((event) => {
        const pendingRequest =
          (event.type === "runtime-request.updated" && event.payload.status === "pending") ||
          (event.type === "turn-item.updated" &&
            event.payload.type === "secret_request" &&
            event.payload.secretStatus === "pending");
        if (isForkProjectHandoffWorkerThreadId(event.threadId)) return pendingRequest;
        return (
          (isForkProjectHandoffThreadId(event.threadId) ||
            forkCoordinatorProjectId(event.threadId) !== null) &&
          (pendingRequest ||
            (event.type === "run.updated" && isTerminalRunStatus(event.payload.status)) ||
            (event.type === "plan.updated" && event.payload.kind === "proposed_plan") ||
            event.type === "subagent.updated" ||
            event.type === "provider-thread.updated")
        );
      }),
      Stream.mapEffect(
        Effect.fnUntraced(
          function* (event) {
            if (event.type === "runtime-request.updated" && event.payload.kind !== "user_input") {
              yield* Effect.sleep(approvalGraceMs);
            }
            if (!isForkProjectHandoffWorkerThreadId(event.threadId)) return event.threadId;
            return (yield* threads.getThreadShell(event.threadId))?.lineage.parentThreadId ?? null;
          },
          Effect.orElseSucceed(() => null),
        ),
        { concurrency: 16, unordered: true },
      ),
      Stream.filter((id) => id !== null),
    );
    // Live events handle the normal path. The sweep recovers missed events and failed deliveries.
    const recover = Stream.make(undefined).pipe(Stream.repeat(Schedule.spaced("1 minute")));
    yield* forkParked(
      Stream.merge(changed, recover).pipe(
        Stream.runForEach((id) =>
          reconcile(id).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not read pending handoffs", { cause }),
            ),
          ),
        ),
      ),
    );
  }),
).pipe(Layer.provide(Layer.merge(CommandReceipts.layer, ThreadCommandExecutor.layer)));
