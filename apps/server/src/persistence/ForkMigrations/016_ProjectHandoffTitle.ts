import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE fork_project_thread_returns ADD COLUMN title TEXT`;
  yield* sql`ALTER TABLE fork_project_thread_returns ADD COLUMN source_message_id TEXT`;
  yield* sql`
    CREATE INDEX fork_project_thread_return_source_pending
    ON fork_project_thread_returns(source_thread_id, source_message_id) WHERE delivered = 0
  `;
  yield* sql`
    CREATE INDEX fork_project_thread_return_request
    ON fork_project_thread_returns(source_message_id, source_thread_id, delivered)
  `;
});
