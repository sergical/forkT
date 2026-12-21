import {
  CommandId,
  ForkCoordinatorError,
  MessageId,
  OrchestratorMcpTarget,
  forkCoordinatorProjectId,
  type EnvironmentId,
  type OrchestratorMcpProjectHandoffInput,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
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
  readProjectHandoffWakeParent,
  type ProjectHandoffCheckout,
  type ProjectHandoffRef,
} from "./projectHandoffReturn.ts";
import { firstLineTitle } from "../mcp/firstLineTitle.ts";

const encodeTarget = Schema.encodeEffect(Schema.fromJsonString(OrchestratorMcpTarget));
const isCoordinatorError = Schema.is(ForkCoordinatorError);

const error = (message: string) => new ForkCoordinatorError({ message });

export class ProjectHandoffRequests extends Context.Service<
  ProjectHandoffRequests,
  {
    readonly submit: (request: {
      readonly commandId: CommandId;
      readonly legacyThreadId: ThreadId;
      readonly legacyCommandId: CommandId;
      readonly sourceThreadId: ThreadId;
      readonly sourceMessageId: MessageId;
      readonly environmentId: EnvironmentId;
      readonly input: OrchestratorMcpProjectHandoffInput;
      readonly limits: DispatchModes;
      readonly resolveCheckout: Effect.Effect<ProjectHandoffCheckout, ForkCoordinatorError>;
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

  const submit: ProjectHandoffRequests["Service"]["submit"] = Effect.fn(
    "ProjectHandoffRequests.submit",
  )(
    function* ({
      commandId,
      legacyCommandId,
      legacyThreadId,
      sourceThreadId,
      sourceMessageId,
      environmentId,
      input,
      limits,
      resolveCheckout,
    }) {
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
        const runId = records?.messages[0]?.runId ?? undefined;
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

      const checkout = yield* resolveCheckout;
      const { threadId } = yield* coordinators.open(
        { projectId: input.projectId, global: false },
        limits,
      );
      const text = [
        `Main handed you a project request: ${input.title}`,
        `Handoff message ID: ${messageId}`,
        `Original source: ${formatThreadLink({ threadId: sourceThreadId, environmentId }, "Main")} (message ${sourceMessageId})`,
        `Worker checkout: ${checkout.checkoutPath}`,
        "Use project context to decide scope before starting workers. Keep changes with one outcome in one thread. Start a separate worker for each independently deliverable outcome. Give each worker a taskType, the decisions it needs, and a completion check. Call delegate_task in async mode with this handoffMessageId and a stable clientRequestId for each worker. A selected alternate checkout stays shared. Otherwise you can use the project Workspace setting or request isolation. Finish planning and launch all workers needed for this request before ending your turn. When the only remaining work depends on their results, call t3_project_handoff_yield with one taskId from this turn. If the tool is unavailable, end the turn. Worker results wake you to verify and report back. If a result arrives while other workers are still needed, end the turn again once you have done what you can. Include the worker thread links and any unresolved blockers in your final reply. The server delivers it to Main.",
        `Requested task type: ${input.taskType}`,
        ...(input.target === undefined
          ? []
          : [`Requested worker target: ${yield* encodeTarget(input.target)}`]),
        ...(input.escalationReason === undefined
          ? []
          : [`Routing reason: ${input.escalationReason}`]),
        "",
        input.task,
      ].join("\n");
      const command = {
        type: "message.dispatch",
        commandId,
        threadId,
        messageId,
        senderThreadId: sourceThreadId,
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      yield* threads.dispatch(command).pipe(
        Effect.provideService(DispatchModeLimit, limits),
        Effect.provideService(ProjectHandoffRegistration, {
          commandId,
          coordinatorThreadId: threadId,
          environmentId,
          sourceThreadId,
          sourceMessageId,
          title: firstLineTitle(input.title) ?? input.title,
          checkout,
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
                : Effect.void,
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
      const committed = yield* accepted;
      if (committed === undefined)
        return yield* error("Could not confirm the project handoff. Retry.");
      return committed;
    },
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
