import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ForkCoordinatorError,
  isForkProjectHandoffThreadId,
  projectReturnPrefix,
  type ForkCoordinatorOpenInput,
} from "@t3tools/contracts/forkCoordinator";
import { type MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const CoordinatorRecord = Schema.Struct({
  scope: Schema.String,
  projectId: ProjectId,
  generation: Schema.Number,
  threadId: ThreadId,
  modelSelection: Schema.fromJsonString(ModelSelection),
  runtimeMode: RuntimeMode,
});
const ProjectTask = Schema.Struct({ projectId: ProjectId });
type CoordinatorRecord = typeof CoordinatorRecord.Type;
const decode = Schema.decodeUnknownEffect(Schema.Array(CoordinatorRecord));
const encodeModel = Schema.encodeEffect(Schema.fromJsonString(ModelSelection));
const failure = () => new ForkCoordinatorError({ message: "Could not access the coordinator." });
const scopeOf = (input: Pick<ForkCoordinatorOpenInput, "projectId" | "global">) =>
  input.global ? "global" : `project:${input.projectId}`;

export function defaultCoordinatorTitle(global: boolean) {
  return global ? "forkT · Main coordinator" : "forkT · Project coordinator";
}

export interface ProjectReport {
  readonly project: string;
  readonly title: string | null;
  readonly report: string | null;
  readonly ordinal: number | null;
}

export class ForkCoordinatorStore extends Context.Service<
  ForkCoordinatorStore,
  {
    readonly get: (
      input: Pick<ForkCoordinatorOpenInput, "projectId" | "global">,
    ) => Effect.Effect<CoordinatorRecord | null, ForkCoordinatorError>;
    readonly destinations: Effect.Effect<
      ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>,
      ForkCoordinatorError
    >;
    readonly reportGroup: (
      threadId: ThreadId,
      messageId: MessageId,
    ) => Effect.Effect<
      {
        readonly original: string | null;
        readonly initialReply: string | null;
        readonly reports: ReadonlyArray<ProjectReport>;
      } | null,
      ForkCoordinatorError
    >;
    readonly listLegacyDefaultTitles: Effect.Effect<
      ReadonlyArray<{ readonly threadId: ThreadId; readonly scope: string }>,
      ForkCoordinatorError
    >;
    /**
     * The coordinator role a thread runs with. Main's task in another project acts for that
     * project, so it gets the project scope with `task: true`.
     */
    readonly forThread: (threadId: ThreadId) => Effect.Effect<
      | (Pick<CoordinatorRecord, "scope" | "projectId" | "threadId"> & {
          readonly task: boolean;
        })
      | null,
      ForkCoordinatorError
    >;
    readonly claim: (
      input: ForkCoordinatorOpenInput & {
        readonly projectId: ProjectId;
        readonly modelSelection: ModelSelection;
        readonly runtimeMode: RuntimeMode;
      },
    ) => Effect.Effect<CoordinatorRecord, ForkCoordinatorError>;
  }
>()("t3/project/ForkCoordinatorStore") {}

export const layer = Layer.effect(
  ForkCoordinatorStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const lookup = Effect.fn("ForkCoordinatorStore.lookup")(function* (
      input: Pick<ForkCoordinatorOpenInput, "projectId" | "global">,
    ) {
      // Removing the host project can race Main reopening, leaving a live thread in a deleted project.
      const rows = yield* sql<{ readonly hostDeletedAt: string | null }>`
        SELECT c.scope, c.project_id AS projectId, c.generation, c.thread_id AS threadId,
               c.model_json AS modelSelection, c.runtime_mode AS runtimeMode, p.deleted_at AS hostDeletedAt
        FROM fork_coordinators c LEFT JOIN projection_projects p ON p.project_id = c.project_id
        WHERE c.scope = ${scopeOf(input)}
      `;
      return {
        current: (yield* decode(rows))[0] ?? null,
        hostDeleted: rows[0]?.hostDeletedAt != null,
      };
    }, Effect.mapError(failure));
    const get: ForkCoordinatorStore["Service"]["get"] = (input) =>
      lookup(input).pipe(Effect.map(({ current, hostDeleted }) => (hostDeleted ? null : current)));
    const forThread = Effect.fn("ForkCoordinatorStore.forThread")(function* (threadId: ThreadId) {
      const coordinator = (yield* sql`
      SELECT scope, project_id AS projectId, generation, thread_id AS threadId, model_json AS modelSelection, runtime_mode AS runtimeMode
      FROM fork_coordinators WHERE thread_id = ${threadId}
    `.pipe(Effect.flatMap(decode)))[0];
      if (coordinator !== undefined) {
        const { scope, projectId, threadId: id } = coordinator;
        return { scope, projectId, threadId: id, task: false };
      }
      const [task] = yield* (
        isForkProjectHandoffThreadId(threadId)
          ? sql`SELECT project_id AS projectId FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId} AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'fork'`
          : sql`
      SELECT t.project_id AS projectId FROM orchestration_v2_projection_threads t
      JOIN fork_coordinators main ON main.scope = 'global'
        AND main.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId')
      WHERE t.thread_id = ${threadId} AND t.project_id <> main.project_id
        AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'

    `
      ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ProjectTask))));
      return task === undefined
        ? null
        : { scope: `project:${task.projectId}`, projectId: task.projectId, threadId, task: true };
    }, Effect.mapError(failure));
    const claim = Effect.fn("ForkCoordinatorStore.claim")(function* (
      input: ForkCoordinatorOpenInput & {
        readonly projectId: ProjectId;
        readonly modelSelection: ModelSelection;
        readonly runtimeMode: RuntimeMode;
      },
    ) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const { current, hostDeleted } = yield* lookup(input);
          const deleted =
            current === null
              ? []
              : yield* sql`SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = ${current.threadId} AND deleted_at IS NOT NULL`;
          if (current !== null && !hostDeleted && deleted.length === 0) {
            const live =
              yield* sql`SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = ${current.threadId}`;
            if (live.length > 0) return current;
            const model = yield* encodeModel(input.modelSelection);
            yield* sql`UPDATE fork_coordinators SET model_json = ${model}, runtime_mode = ${input.runtimeMode} WHERE scope = ${current.scope}`;
            return {
              ...current,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
            };
          }
          const scope = scopeOf(input);
          const generation = (current?.generation ?? 0) + 1;
          const threadId = ThreadId.make(`fork:${scope}:${generation}`);
          const model = yield* encodeModel(input.modelSelection);
          yield* sql`
        INSERT INTO fork_coordinators (scope, project_id, generation, thread_id, model_json, runtime_mode)
        VALUES (${scope}, ${input.projectId}, ${generation}, ${threadId}, ${model}, ${input.runtimeMode})
        ON CONFLICT (scope) DO UPDATE SET project_id = excluded.project_id, generation = excluded.generation,
          thread_id = excluded.thread_id, model_json = excluded.model_json, runtime_mode = excluded.runtime_mode
      `;
          return {
            scope,
            projectId: input.projectId,
            generation,
            threadId,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
          };
        }),
      );
    }, Effect.mapError(failure));
    // Start with the coordinator registry so opening a workspace never scans all its threads.
    const listLegacyDefaultTitles = sql<{ readonly threadId: ThreadId; readonly scope: string }>`
      SELECT c.thread_id AS threadId, c.scope
      FROM fork_coordinators c CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id
      WHERE t.deleted_at IS NULL AND t.title = CASE WHEN c.scope = 'global'
        THEN 'T3 fork · Main coordinator' ELSE 'T3 fork · Project coordinator' END
        AND coalesce(json_extract(t.payload_json, '$.titleRenamed'), 0) = 0
    `.pipe(Effect.mapError(failure));
    const destinations = sql<{ id: ProjectId; title: string }>`
      SELECT project_id AS id, title FROM projection_projects
      WHERE deleted_at IS NULL AND archived_at IS NULL
    `.pipe(Effect.mapError(failure));

    // Resolve the group when Main starts the return. A fast project can finish before
    // the user turn has even dispatched its last handoff. Delivery flags also lag commits.
    const reportGroup = Effect.fn("ForkCoordinatorStore.reportGroup")(function* (
      threadId: ThreadId,
      messageId: MessageId,
    ) {
      const [source] = yield* sql<{
        sourceId: MessageId;
        original: string | null;
        initialReply: string | null;
      }>`
        SELECT h.source_message_id AS sourceId, substr(json_extract(m.payload_json, '$.text'), 1, 12001) AS original,
          (SELECT substr(json_extract(a.payload_json, '$.text'), 1, 3000)
           FROM orchestration_v2_projection_messages a
           WHERE a.thread_id = m.thread_id AND a.run_id = m.run_id AND a.role = 'assistant' AND a.streaming = 0
           ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1) AS initialReply
        FROM fork_project_thread_returns h
        LEFT JOIN orchestration_v2_projection_messages m ON m.thread_id = h.source_thread_id AND m.message_id = h.source_message_id
        WHERE h.run_id = ${messageId.slice(projectReturnPrefix.length)}
          AND h.source_thread_id = ${threadId} AND h.source_message_id IS NOT NULL`;
      if (!source) return null;
      const reports = yield* sql<ProjectReport>`
        SELECT coalesce(p.title, h.project_thread_id) AS project, h.title, r.ordinal,
          substr(json_extract(m.payload_json, '$.text'), 1, 4001) AS report
        FROM fork_project_thread_returns h
        LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = h.project_thread_id
        LEFT JOIN projection_projects p ON p.project_id = t.project_id
        LEFT JOIN orchestration_v2_projection_messages m ON m.message_id = ${projectReturnPrefix} || h.run_id AND m.thread_id = h.source_thread_id
        LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id
        WHERE h.source_thread_id = ${threadId} AND h.source_message_id = ${source.sourceId}
        ORDER BY h.rowid`;
      return { original: source.original, initialReply: source.initialReply, reports };
    }, Effect.mapError(failure));
    return ForkCoordinatorStore.of({
      destinations,
      get,
      forThread,
      claim,
      listLegacyDefaultTitles,
      reportGroup,
    });
  }),
);
