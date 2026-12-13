import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE fork_dream_reviews AS d
    SET launch_attempts = CASE WHEN EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs r
      WHERE r.thread_id = d.thread_id AND r.ordinal = 1
    ) THEN 1 ELSE 0 END
    WHERE d.launch_attempts IS NULL AND d.snapshot_json IS NOT NULL
      AND d.suggestions_json IS NULL
      AND EXISTS (
        SELECT 1 FROM fork_dream_requests req
        WHERE req.dream_id = d.thread_id AND req.command_id = d.command_id AND req.automatic = 1
      )`;
});
