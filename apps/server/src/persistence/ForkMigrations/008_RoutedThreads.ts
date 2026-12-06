import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A null task_type means the user chose the account, so no pool's billing switch applies.
  yield* sql`
    CREATE TABLE fork_routed_threads (
      thread_id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      task_type TEXT,
      reason TEXT NOT NULL
    )
  `;
});
