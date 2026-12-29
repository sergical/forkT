import {
  OrchestratorMcpTarget,
  type OrchestratorMcpProjectHandoffInput,
} from "@t3tools/contracts/orchestratorMcp";
import { type OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ForkCoordinatorError, forkCoordinatorProjectId } from "@t3tools/contracts/forkCoordinator";
import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as CommandReceipts from "../orchestration-v2/CommandReceiptStore.ts";
import { DispatchModeLimit, type DispatchModes } from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ForkCoordinator from "./ForkCoordinatorService.ts";
import * as ProjectService from "./ProjectService.ts";
import {
  ProjectHandoffRegistration,
  projectHandoffMessagePrefix,
  earlierHandoffWorkersNote,
  projectHandoffTask,
  projectHandoffWorkerThreadId,
  readProjectHandoffWakeParent,
  withHandoffNote,
  type ProjectHandoffCheckout,
  type ProjectHandoffRef,
  type ProjectHandoffWorkerLaunch,
} from "./projectHandoffReturn.ts";
import { expectsProjectEdits, projectReportSchema } from "./projectHandoffOutcomes.ts";
import { firstLineTitle } from "../mcp/firstLineTitle.ts";

const encodeTarget = Schema.encodeEffect(Schema.fromJsonString(OrchestratorMcpTarget));
const isCoordinatorError = Schema.is(ForkCoordinatorError);

const error = (message: string) => new ForkCoordinatorError({ message });

const READ_ONLY_TASK_TYPES: ReadonlySet<OrchestratorMcpProjectHandoffInput["taskType"]> = new Set([
  "plan",
  "review",
  "explore",
]);

const READ_ONLY_RULE =
  "This is read-only work. Do not edit, create or delete files in the project, commit, push, or change anything in an outside service.";

function workerPrompt(
  input: OrchestratorMcpProjectHandoffInput,
  { editing, readOnly }: { readonly editing: boolean; readonly readOnly: boolean },
): string {
  return [
    `Main handed this project a request: ${input.title}`,
    `Task type: ${input.taskType}`,
    ...(input.outcomes === undefined
      ? []
      : [
          "Requested results:",
          ...input.outcomes.map(({ title, proof }) => `- ${title} (${proof})`),
        ]),
    readOnly
      ? READ_ONLY_RULE
      : editing
        ? "Use the file editing tool for changes, then verify them."
        : "Change files only if the request below asks for it.",
    "You own this request. Do the work in this thread. Your final reply goes to the project coordinator, so include each result, the command, file or page that shows it, and the absolute path of any file you changed.",
    "",
    input.task,
  ].join("\n");
}

export class ProjectHandoffRequests extends Context.Service<
  ProjectHandoffRequests,
  {
    readonly submit: (request: {
      readonly commandId: CommandId;
      readonly continuing: boolean;
      readonly legacyThreadId: ThreadId;
      readonly legacyCommandId: CommandId;
      readonly sourceThreadId: ThreadId;
      readonly sourceMessageId: MessageId;
      readonly environmentId: EnvironmentId;
      readonly input: OrchestratorMcpProjectHandoffInput;
      readonly limits: DispatchModes;
      readonly resolveCheckout: Effect.Effect<ProjectHandoffCheckout, ForkCoordinatorError>;
      /** Used only for a handoff that starts its worker at once. */
      readonly worker: {
        /** Picks the worker's model, modes and workspace. */
        readonly resolve: (handoff: {
          readonly commandId: CommandId;
          readonly coordinatorThreadId: ThreadId;
          readonly checkout: ProjectHandoffCheckout;
          readonly task: string;
        }) => Effect.Effect<ProjectHandoffWorkerLaunch, ForkCoordinatorError>;
        /** Prepares the workspace its first run waits for. */
        readonly prepare: (run: {
          readonly commandId: CommandId;
          readonly threadId: ThreadId;
          readonly runId: RunId;
        }) => Effect.Effect<void>;
      };
    }) => Effect.Effect<
      {
        readonly threadId: ThreadId;
        readonly title: string;
        readonly checkoutPath: string;
        readonly messageId?: MessageId;
        readonly runId?: RunId;
      },
      ForkCoordinatorError
    >;
    readonly checkoutForRun: (run: OrchestrationV2Run | undefined) => Effect.Effect<
      | {
          readonly checkout: ProjectHandoffCheckout;
          readonly messageId: MessageId;
          readonly request: ProjectHandoffRef | undefined;
        }
      | undefined,
      ForkCoordinatorError
    >;
  }
>()("t3/project/ProjectHandoffRequests") {}

const make = Effect.gen(function* () {
  const coordinators = yield* ForkCoordinator.ForkCoordinatorService;
  const receipts = yield* CommandReceipts.CommandReceiptStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectService.ProjectService;
  // A batch submits in parallel, and each edit must see the edits accepted before it.
  const submissions = yield* KeyedLock.make<ProjectId>();
  const checkoutForMessage = Effect.fn("ProjectHandoffRequests.checkoutForMessage")(
    function* (threadId: ThreadId, runId: RunId, messageId: MessageId) {
      if (
        forkCoordinatorProjectId(threadId) === null ||
        !messageId.startsWith(projectHandoffMessagePrefix)
      )
        return null;
      const [row] = yield* sql<ProjectHandoffCheckout & { readonly title: string | null }>`
      SELECT checkout_path AS checkoutPath, checkout_worktree_path AS worktreePath,
        checkout_branch AS branch, title
      FROM fork_project_thread_returns WHERE run_id = ${runId}
        AND project_thread_id = ${threadId} AND checkout_path IS NOT NULL
    `;
      if (row === undefined) return null;
      const { title, ...checkout } = row;
      // Handoffs registered before titles were stored keep their workers as plain rows.
      return { checkout, request: title === null ? undefined : { id: runId, title } };
    },
    Effect.mapError(() => error("Could not read the project handoff checkout. Retry.")),
  );

  const checkoutForRun: ProjectHandoffRequests["Service"]["checkoutForRun"] = Effect.fn(
    "ProjectHandoffRequests.checkoutForRun",
  )(
    function* (initialRun: OrchestrationV2Run | undefined) {
      if (initialRun === undefined || forkCoordinatorProjectId(initialRun.threadId) === null)
        return;
      const threadId = initialRun.threadId;
      let run: OrchestrationV2Run | undefined = initialRun;
      while (run !== undefined) {
        const current: OrchestrationV2Run = run;
        const saved = yield* checkoutForMessage(threadId, current.id, current.userMessageId);
        if (saved !== null) return { ...saved, messageId: current.userMessageId };
        let parentId: RunId | undefined =
          current.restartContinuationOfRunId ??
          current.usageLimitContinuationOfRunId ??
          current.manualContinuationOfRunId;
        const plan = current.sourcePlanRef;
        if (parentId === undefined && plan?.threadId === threadId) {
          const [source] = yield* sql<{ run_id: RunId | null }>`
            SELECT run_id FROM orchestration_v2_projection_plans
            WHERE thread_id = ${threadId} AND plan_id = ${plan.planId} AND kind = 'proposed_plan'
          `;
          parentId = source?.run_id ?? undefined;
        }
        if (parentId === undefined) {
          const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
            messageIds: [current.userMessageId],
          });
          parentId = yield* readProjectHandoffWakeParent(
            threadId,
            messages[0],
            threads.getThreadRecords,
          );
        }
        if (parentId === undefined) return;
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
          runIds: [parentId],
        });
        const parent = runs[0];
        if (parent === undefined || parent.ordinal >= current.ordinal) return;
        run = parent;
      }
    },
    Effect.mapError((cause) =>
      isCoordinatorError(cause)
        ? cause
        : error("Could not read the project handoff checkout. Retry."),
    ),
  );

  const pendingEdits = Effect.fn("ProjectHandoffRequests.pendingEdits")(function* (
    threadId: ThreadId,
    sourceThreadId: ThreadId,
  ) {
    const rows = yield* sql<{ runId: RunId; title: string | null }>`
      SELECT handoff.run_id AS runId, handoff.title FROM fork_project_thread_returns AS handoff
      WHERE handoff.project_thread_id = ${threadId} AND handoff.source_thread_id = ${sourceThreadId}
        AND (handoff.delivered = 0 OR EXISTS (
          -- A worker that hit a usage limit has reported, but goes on editing once the limit resets.
          SELECT 1 FROM orchestration_v2_projection_subagents AS task
          JOIN orchestration_v2_projection_threads AS worker
            ON worker.thread_id = task.child_thread_id
          JOIN orchestration_v2_projection_runs AS latest ON latest.thread_id = worker.thread_id
          WHERE task.thread_id = handoff.project_thread_id
            -- A replacement worker belongs to the turn that reviewed the first result.
            AND handoff.run_id IN (task.run_id,
              json_extract(worker.payload_json, '$.lineage.projectHandoff.id'))
            AND worker.archived_at IS NULL
            AND latest.ordinal = (SELECT max(ordinal) FROM orchestration_v2_projection_runs
              WHERE thread_id = worker.thread_id)
            AND (latest.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
              OR (json_extract(worker.payload_json, '$.limitRecovery.autoResume') = 1
                AND json_extract(worker.payload_json, '$.limitRecovery.runId') = latest.run_id
                AND json_extract(worker.payload_json, '$.settledOverride') IS NOT 'settled'))))
    `;
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runIds: rows.map((row) => row.runId),
    });
    return rows.flatMap(({ runId, title }) => {
      const run = runs.find((candidate) => candidate.id === runId);
      return run !== undefined && expectsProjectEdits(run.outputSchema)
        ? [{ title, messageId: run.userMessageId }]
        : [];
    });
  });

  const coordinatorBusy = Effect.fn("ProjectHandoffRequests.coordinatorBusy")(function* (
    threadId: ThreadId,
  ) {
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["preparing", "queued", "starting", "running", "waiting"],
    });
    return runs.some((run) => run.waitsForHandoffRunId === undefined);
  });

  const earlierHandoff = Effect.fn("ProjectHandoffRequests.earlierHandoff")(function* (
    projectId: ProjectId,
    messageId: MessageId,
  ) {
    const [row] = yield* sql<{
      runId: RunId;
      threadId: ThreadId;
      title: string | null;
      delivered: number;
    }>`
      SELECT handoff.run_id AS runId, handoff.project_thread_id AS threadId, handoff.title,
        handoff.delivered
      FROM orchestration_v2_projection_messages AS message
      JOIN fork_project_thread_returns AS handoff ON handoff.run_id = message.run_id
      WHERE message.message_id = ${messageId}
    `;
    if (row === undefined || forkCoordinatorProjectId(row.threadId) !== projectId) {
      return yield* error(
        "Nothing was sent. dependsOn must be the messageId of an earlier handoff to this project.",
      );
    }
    return row;
  });

  const submit: ProjectHandoffRequests["Service"]["submit"] = Effect.fn(
    "ProjectHandoffRequests.submit",
  )(
    function* ({
      commandId: projectCommandId,
      continuing,
      legacyCommandId,
      legacyThreadId,
      sourceThreadId,
      sourceMessageId,
      environmentId,
      input,
      limits,
      resolveCheckout,
      worker,
    }) {
      // Older builds used one receipt per project and Main message. Keep those receipts
      // replayable without making new independent tasks collide, even on concurrent calls.
      const previous = yield* receipts.getByCommandId(projectCommandId);
      const task = input.task.trim();
      const sameTask = (text: string) => projectHandoffTask(text) === task;
      const key =
        input.clientRequestId === undefined
          ? `task:${hashTelemetryId(input.checkoutPath === undefined ? task : `${input.checkoutPath}\n${task}`)}`
          : `request:${encodeURIComponent(input.clientRequestId)}`;
      const previousMessage = Option.isSome(previous)
        ? (yield* threads.getThreadRecords(previous.value.threadId, ["messages"], {
            messageIds: [MessageId.make(projectHandoffMessagePrefix + projectCommandId)],
          })).messages[0]
        : undefined;
      // Earlier builds left a chosen checkout out of the key, so a retry can match that receipt.
      const uncheckedId = CommandId.make(`${projectCommandId}:task:${hashTelemetryId(task)}`);
      const acceptedUnchecked = Effect.gen(function* () {
        if (input.clientRequestId !== undefined || input.checkoutPath === undefined) return false;
        const receipt = yield* receipts.getByCommandId(uncheckedId);
        if (Option.isNone(receipt) || receipt.value.status !== "accepted") return false;
        const { threadId } = receipt.value;
        const uncheckedMessageId = MessageId.make(projectHandoffMessagePrefix + uncheckedId);
        const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
          messageIds: [uncheckedMessageId],
        });
        const runId = messages[0]?.runId;
        if (runId == null) return false;
        // That worker has its own copy of the project, without the edits in this checkout.
        const isolated = yield* sql`SELECT 1 FROM orchestration_v2_projection_runs
          WHERE thread_id = ${projectHandoffWorkerThreadId(uncheckedId)} AND ordinal = 1
            AND json_extract(payload_json, '$.workspacePreparation.type') = 'worktree'`;
        if (isolated.length > 0) return false;
        const saved = yield* checkoutForMessage(threadId, runId, uncheckedMessageId);
        return saved?.checkout.checkoutPath === (yield* resolveCheckout).checkoutPath;
      });
      const commandId =
        previousMessage && sameTask(previousMessage.text)
          ? projectCommandId
          : (yield* acceptedUnchecked)
            ? uncheckedId
            : CommandId.make(`${projectCommandId}:${key}`);
      const messageId = MessageId.make(projectHandoffMessagePrefix + commandId);
      const accepted = Effect.gen(function* () {
        const current = yield* receipts.getByCommandId(commandId);
        const receipt = Option.isSome(current)
          ? current
          : yield* receipts.getByCommandId(legacyCommandId);
        if (Option.isNone(receipt)) return;
        const { threadId, commandType, status } = receipt.value;
        const legacy = threadId === legacyThreadId && commandType === "thread.create";
        if (
          status !== "accepted" ||
          (!legacy &&
            (commandType !== "message.dispatch" ||
              forkCoordinatorProjectId(threadId) !== input.projectId))
        ) {
          return yield* error("This handoff request ID is already in use.");
        }
        const shell = yield* threads.getThreadShell(threadId);
        if (shell !== null && shell.projectId !== input.projectId) {
          return yield* error("This handoff request ID is already in use.");
        }
        const records =
          legacy || shell === null
            ? undefined
            : yield* threads.getThreadRecords(threadId, ["messages"], { messageIds: [messageId] });
        const stored = records?.messages[0];
        if (stored !== undefined && !sameTask(stored.text)) {
          return yield* error(
            "This clientRequestId belongs to a different task. Nothing new was sent. For separate work retry with a new clientRequestId.",
          );
        }
        const runId = stored?.runId ?? undefined;
        const checkout =
          runId === undefined
            ? undefined
            : (yield* checkoutForMessage(threadId, runId, messageId))?.checkout;
        const project =
          legacy && shell?.worktreePath == null
            ? yield* projects.getById(input.projectId)
            : Option.none();
        const checkoutPath =
          checkout?.checkoutPath ??
          (legacy
            ? (shell?.worktreePath ??
              Option.map(project, (project) => project.workspaceRoot).pipe(Option.getOrUndefined))
            : undefined);
        if (checkoutPath === undefined)
          return yield* error("Could not read the checkout for this handoff.");
        return {
          threadId,
          checkoutPath,
          ...(runId === undefined ? {} : { runId }),
          title: shell?.title ?? input.title,
          ...(legacy ? {} : { messageId }),
        };
      });
      const saved = yield* accepted;
      if (saved !== undefined) return saved;

      if (continuing && input.clientRequestId === undefined) {
        const prior = yield* sql<{ title: string | null; threadId: ThreadId }>`
          SELECT h.title, h.project_thread_id AS threadId FROM fork_project_thread_returns h
          JOIN orchestration_v2_projection_threads t ON t.thread_id = h.project_thread_id
          WHERE h.source_thread_id = ${sourceThreadId} AND h.source_message_id = ${sourceMessageId}
            AND t.project_id = ${input.projectId}
        `;
        if (prior.length > 0) {
          const links = prior.map((row) =>
            formatThreadLink({ environmentId, threadId: row.threadId }, row.title ?? "Project"),
          );
          return yield* error(
            `Already sent before resuming: ${links.join(", ")}. Check those requests first. Only send additional work with a new clientRequestId.`,
          );
        }
      }
      const checkout = yield* resolveCheckout;
      const { threadId } = yield* coordinators.open(
        { projectId: input.projectId, global: false },
        limits,
      );
      const outputSchema = projectReportSchema(input);
      const editing = expectsProjectEdits(outputSchema);
      const readOnly = !editing && READ_ONLY_TASK_TYPES.has(input.taskType);
      const linkTo = (id: ThreadId, label: string) =>
        formatThreadLink({ threadId: id, environmentId }, label);
      if (input.dependsOn === undefined && editing) {
        const pending = yield* pendingEdits(threadId, sourceThreadId);
        if (pending.length > 0) {
          return yield* error(
            `Nothing was sent. Other edits in this project are not finished yet: ${pending.map((row) => `${row.title ?? "Untitled"} (${row.messageId})`).join(", ")}. If this changes the same artifact or needs that result, retry with dependsOn set to that message ID. If it is independent, retry with dependsOn: null.`,
          );
        }
      }
      const earlier =
        input.dependsOn == null
          ? undefined
          : yield* earlierHandoff(input.projectId, input.dependsOn);
      const coordinator = yield* threads.getThreadShell(threadId);
      // A free coordinator splits work with several results, and one in Plan mode proposes a plan.
      const coordinatorPlans =
        coordinator?.interactionMode === "plan" ||
        (!readOnly && (input.outcomes?.length ?? 1) > 1 && !(yield* coordinatorBusy(threadId)));
      const startsWorker = earlier === undefined && !coordinatorPlans;
      const launch = startsWorker
        ? yield* worker.resolve({
            commandId,
            coordinatorThreadId: threadId,
            checkout,
            task: workerPrompt(input, { editing, readOnly }),
          })
        : undefined;
      const request = [
        `Main handed you a project request: ${input.title}`,
        `Handoff message ID: ${messageId}`,
        `Original source: ${formatThreadLink({ threadId: sourceThreadId, environmentId }, "Main")} (message ${sourceMessageId})`,
        `Worker checkout: ${checkout.checkoutPath}`,
        ...(launch === undefined
          ? [
              ...(earlier === undefined
                ? []
                : [
                    `Builds on the earlier handoff ${earlier.title ?? "without a title"} (${input.dependsOn}). Check its result first, and report this request as blocked if it needs something that one did not deliver. If this changes the same artifact or needs its worker's files, continue in that worker with t3_thread_send instead of starting a new one.`,
                  ]),
              "Use the local instructions, files and tests. Dispatch one worker now per independent deliverable that needs a new worker. Workers do all the work, read-only research included, so later requests never wait for this turn. Keep all edits to one artifact together. On Codex invoke mcp__t3_code_direct.delegate_task directly or find delegate_task in ALL_TOOLS. Use async mode, taskType, this handoffMessageId and a stable clientRequestId. Give each worker the relevant constraints. Ask it to use the file editing tool, verify its work and return absolute changed paths and results. Use shared for a selected checkout. Have them do the available local work even if a remote step is blocked.",
              "Once all workers are launched, call t3_project_handoff_yield with a taskId from this turn or end the turn. Do not poll or submit results while waiting. Results wake you. Check each outcome against the files and actual results, then use t3_submit_output (on Codex find it in ALL_TOOLS). After submitting, end the turn with the full report as your reply. Main shows a digest that links to it. Report only this request. Never treat starting work as completing it. Main receives the results and worker links automatically.",
            ]
          : [
              `Worker already started: ${linkTo(projectHandoffWorkerThreadId(commandId), input.title)}. It does the work in its own thread, so do not repeat it here.`,
              "Its result wakes you. Check each outcome against that result and any changed files, then use t3_submit_output (on Codex find it in ALL_TOOLS). After submitting, end the turn with the full report as your reply. Main shows a digest that links to it. If an outcome is missing, start another worker with delegate_task in async mode, with taskType, this handoffMessageId and a stable clientRequestId, then end the turn. On Codex invoke mcp__t3_code_direct.delegate_task directly or find delegate_task in ALL_TOOLS. Report only this request. Main receives the results and worker links automatically.",
            ]),
        ...(readOnly ? [READ_ONLY_RULE] : []),
        `Requested task type: ${input.taskType}`,
        ...(input.target === undefined
          ? []
          : [`Requested worker target: ${yield* encodeTarget(input.target)}`]),
        ...(input.escalationReason === undefined
          ? []
          : [`Routing reason: ${input.escalationReason.replaceAll(/\s+/g, " ")}`]),
        "",
        input.task,
      ].join("\n");
      // Until the earlier handoff reports, another worker can still replace its first one.
      const text =
        earlier?.delivered === 1
          ? withHandoffNote(
              request,
              yield* earlierHandoffWorkersNote(earlier, environmentId).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
              ),
            )
          : request;
      const command = {
        type: "message.dispatch",
        commandId,
        threadId,
        messageId,
        senderThreadId: sourceThreadId,
        outputSchema,
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const dispatch = threads.dispatch(command).pipe(
        Effect.provideService(DispatchModeLimit, limits),
        Effect.provideService(ProjectHandoffRegistration, {
          commandId,
          coordinatorThreadId: threadId,
          environmentId,
          sourceThreadId,
          sourceMessageId,
          title: firstLineTitle(input.title) ?? input.title,
          checkout,
          ...(launch === undefined ? {} : { worker: launch }),
          ...(earlier === undefined || earlier.delivered === 1
            ? {}
            : { waitsForRunId: earlier.runId }),
        }),
        // Another retry can commit first, including against a replaced coordinator generation.
        Effect.catch((cause) =>
          accepted.pipe(
            Effect.flatMap((saved) =>
              saved === undefined
                ? Effect.fail(
                    error(
                      "Could not queue the handoff in the project coordinator. Check its provider and modes, then retry.",
                    ),
                  )
                : Effect.undefined,
            ),
            Effect.tapError(() =>
              Effect.logWarning("Project coordinator handoff dispatch failed", {
                commandId,
                cause,
              }),
            ),
          ),
        ),
      );
      // Only this call prepares the worker's checkout, so a caller that goes away must not stop it.
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const dispatched = yield* dispatch;
          for (const { event } of dispatched?.storedEvents ?? []) {
            if (event.type === "run.created" && event.payload.workspacePreparation !== undefined) {
              const { threadId: workerThreadId, id: runId } = event.payload;
              yield* worker.prepare({ commandId, threadId: workerThreadId, runId });
            }
          }
        }),
      );
      const committed = yield* accepted;
      if (committed === undefined)
        return yield* error("Could not confirm the project handoff. Retry.");
      return committed;
    },
    (effect, { input }) => submissions.withLock(input.projectId, effect),
    Effect.mapError((cause) =>
      isCoordinatorError(cause)
        ? cause
        : error("Could not read the project handoff receipt. Retry."),
    ),
  );

  return ProjectHandoffRequests.of({ submit, checkoutForRun });
});

export const layer = Layer.effect(ProjectHandoffRequests, make).pipe(
  Layer.provide(CommandReceipts.layer),
);
