import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE fork_dream_reviews ADD COLUMN reply_status TEXT`;
  yield* sql`CREATE INDEX fork_dream_replies_due ON fork_dream_reviews(thread_id) WHERE reply_status = 'waiting'`;
});
