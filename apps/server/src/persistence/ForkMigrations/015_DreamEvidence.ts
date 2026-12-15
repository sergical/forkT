import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { pendingDreamSuggestions } from "../../project/forkDreamQueue.ts";
import { activeWording, sameWording, supportedByUser } from "../../project/forkMemoryQuality.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pending = yield* pendingDreamSuggestions(sql);
  for (const [scope, rows] of Map.groupBy(pending, (row) => row.scope)) {
    const known = [...(yield* activeWording(sql, scope))];
    for (const { threadId, position, suggestion } of rows) {
      if (suggestion.action === "retire") continue;
      // Old snapshots labeled reports and scheduled tasks as user messages.
      const authors = yield* sql<{
        threadId: string;
        updatedAt: string;
      }>`
        SELECT m.thread_id AS threadId, m.updated_at AS updatedAt
        FROM fork_dream_reviews d JOIN json_each(d.suggestions_json,${`$[${position}].sources`}) s
        JOIN orchestration_v2_projection_messages m
          ON m.thread_id=s.value ->> 'threadId' AND m.message_id=s.value ->> 'messageId'
        WHERE d.thread_id=${threadId} AND m.role='user' AND json_valid(m.payload_json) AND m.payload_json ->> 'createdBy'='user'
          AND m.payload_json ->> 'scheduledTaskId' IS NULL`;
      const repeated =
        suggestion.action === "new" &&
        known.some(
          (note) => note.id === suggestion.memoryId || sameWording(note, suggestion.proposed),
        );
      if (!repeated && supportedByUser(scope, suggestion, authors)) {
        known.push({ id: suggestion.memoryId, ...suggestion.proposed });
        continue;
      }
      // Keep the proposal in Activity so Undo can put it back in the queue.
      yield* sql`UPDATE fork_dream_reviews SET suggestions_json=json_set(suggestions_json,
        ${`$[${position}].status`},'kept') WHERE thread_id=${threadId}`;
    }
  }
});
