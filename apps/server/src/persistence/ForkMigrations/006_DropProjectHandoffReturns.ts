import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Main's project handoffs are delegated tasks now; their results return through the task.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS fork_project_handoff_returns`;
});
