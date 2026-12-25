import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ForkTaskType } from "@t3tools/contracts/forkCoordinator";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** How a thread's account was chosen: the pool whose billing switch applies, or null for the user. */
export const ForkRoutedThread = Schema.Struct({
  instanceId: ProviderInstanceId,
  taskType: Schema.NullOr(ForkTaskType),
  reason: Schema.String,
});
export type ForkRoutedThread = typeof ForkRoutedThread.Type;
const decode = Schema.decodeUnknownEffect(Schema.Array(ForkRoutedThread));

export class ForkRoutedThreadsError extends Schema.TaggedError<ForkRoutedThreadsError>()(
  "ForkRoutedThreadsError",
  { cause: Schema.Defect() },
) {}

export class ForkRoutedThreads extends Context.Service<
  ForkRoutedThreads,
  {
    readonly record: (
      threadId: ThreadId,
      route: ForkRoutedThread,
    ) => Effect.Effect<void, ForkRoutedThreadsError>;
    /** Undefined only when nothing was recorded; a failed read must not loosen billing. */
    readonly get: (
      threadId: ThreadId,
    ) => Effect.Effect<ForkRoutedThread | undefined, ForkRoutedThreadsError>;
  }
>()("t3/project/ForkRoutedThreads") {}

export const layer = Layer.effect(
  ForkRoutedThreads,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const record = Effect.fn("ForkRoutedThreads.record")(
      function* (threadId: ThreadId, route: ForkRoutedThread) {
        yield* sql`INSERT OR REPLACE INTO fork_routed_threads (thread_id, instance_id, task_type, reason) VALUES (${threadId}, ${route.instanceId}, ${route.taskType}, ${route.reason})`;
      },
      Effect.mapError((cause) => new ForkRoutedThreadsError({ cause })),
    );
    const get = Effect.fn("ForkRoutedThreads.get")(
      function* (threadId: ThreadId) {
        const rows =
          yield* sql`SELECT instance_id AS "instanceId", task_type AS "taskType", reason FROM fork_routed_threads WHERE thread_id = ${threadId}`.pipe(
            Effect.flatMap(decode),
          );
        return rows[0];
      },
      Effect.mapError((cause) => new ForkRoutedThreadsError({ cause })),
    );
    return { record, get };
  }),
);

const noRecords: ForkRoutedThreads["Service"] = {
  record: () => Effect.void,
  get: () => Effect.undefined,
};

/** Servers and tests without this layer simply keep no records. */
export const optional = Effect.serviceOption(ForkRoutedThreads).pipe(
  Effect.map(Option.getOrElse(() => noRecords)),
);
