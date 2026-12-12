import {
  CommandId,
  ForkCoordinatorError,
  MessageId,
  OrchestratorMcpTarget,
  forkCoordinatorProjectId,
  type EnvironmentId,
  type OrchestratorMcpProjectHandoffInput,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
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
import { ProjectHandoffRegistration } from "./projectHandoffReturn.ts";

const encodeTarget = Schema.encodeEffect(Schema.fromJsonString(OrchestratorMcpTarget));
const isCoordinatorError = Schema.is(ForkCoordinatorError);

const messagePrefix = "message:project-handoff:";
const error = (message: string) => new ForkCoordinatorError({ message });

export class ProjectHandoffRequests extends Context.Service<
  ProjectHandoffRequests,
  {
    readonly submit: (request: {
      readonly commandId: CommandId;
      readonly legacyThreadId: ThreadId;
      readonly sourceThreadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly input: OrchestratorMcpProjectHandoffInput;
      readonly limits: DispatchModes;
    }) => Effect.Effect<
      {
        readonly threadId: ThreadId;
        readonly title: string;
        readonly messageId?: MessageId;
        readonly runId?: RunId;
      },
      ForkCoordinatorError
    >;
    readonly ownsMessage: (
      threadId: ThreadId,
      runId: RunId,
      messageId: MessageId,
    ) => Effect.Effect<boolean, ForkCoordinatorError>;
  }
>()("t3/project/ProjectHandoffRequests") {}

const make = Effect.gen(function* () {
  const coordinators = yield* ForkCoordinator.ForkCoordinatorService;
  const receipts = yield* CommandReceipts.CommandReceiptStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;

  const submit: ProjectHandoffRequests["Service"]["submit"] = Effect.fn(
    "ProjectHandoffRequests.submit",
  )(
    function* ({ commandId, legacyThreadId, sourceThreadId, environmentId, input, limits }) {
      const messageId = MessageId.make(messagePrefix + commandId);
      const accepted = Effect.gen(function* () {
        const receipt = yield* receipts.getByCommandId(commandId);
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
        return {
          threadId,
          ...(runId === undefined ? {} : { runId }),
          title: shell?.title ?? input.title,
          ...(legacy ? {} : { messageId }),
        };
      });
      const saved = yield* accepted;
      if (saved !== undefined) return saved;

      const { threadId } = yield* coordinators.open({ projectId: input.projectId, global: false });
      const text = [
        `Main handed you a project request: ${input.title}`,
        `Handoff message ID: ${messageId}`,
        "Plan the work here before starting workers. For each worker, use delegate_task with this handoffMessageId and a stable clientRequestId for that worker. Use async mode and let worker results wake you. Include worker thread links in the final reply. Your final reply or blocker returns to Main automatically.",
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

  const ownsMessage = Effect.fn("ProjectHandoffRequests.ownsMessage")(
    function* (threadId: ThreadId, runId: RunId, messageId: MessageId) {
      if (forkCoordinatorProjectId(threadId) === null || !messageId.startsWith(messagePrefix))
        return false;
      const rows = yield* sql`
      SELECT run_id FROM fork_project_thread_returns WHERE run_id = ${runId}
        AND project_thread_id = ${threadId}
    `;
      return rows.length > 0;
    },
    Effect.mapError(() => error("Could not read the project handoff receipt. Retry.")),
  );

  return ProjectHandoffRequests.of({ submit, ownsMessage });
});

export const layer = Layer.effect(ProjectHandoffRequests, make).pipe(
  Layer.provide(CommandReceipts.layer),
);
