import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE fork_project_thread_returns ADD COLUMN checkout_path TEXT`;
  yield* sql`ALTER TABLE fork_project_thread_returns ADD COLUMN checkout_worktree_path TEXT`;
  yield* sql`ALTER TABLE fork_project_thread_returns ADD COLUMN checkout_branch TEXT`;
});
