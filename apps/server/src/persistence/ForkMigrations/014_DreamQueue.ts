import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { pendingDreamSuggestions, sameDreamSuggestion } from "../../project/forkDreamQueue.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pending = yield* pendingDreamSuggestions(sql);
  const kept: Array<(typeof pending)[number]> = [];
  const duplicates: Array<(typeof pending)[number]> = [];
  for (const item of pending) {
    const repeated = kept.some(
      (other) =>
        other.scope === item.scope && sameDreamSuggestion(other.suggestion, item.suggestion),
    );
    if (repeated) duplicates.push(item);
    else kept.push(item);
  }
  // Removing the last entry first preserves the earlier JSON array positions.
  for (const item of duplicates.reverse()) {
    yield* sql`UPDATE fork_dream_reviews SET suggestions_json=json_remove(suggestions_json,${`$[${item.position}]`})
      WHERE thread_id=${item.threadId}`;
  }
});
