import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE fork_dream_reviews ADD COLUMN retry_of TEXT REFERENCES fork_dream_reviews(thread_id)`;
  yield* sql`CREATE UNIQUE INDEX fork_dream_one_retry ON fork_dream_reviews(retry_of)`;
  yield* sql`ALTER TABLE fork_dream_reviews ADD COLUMN launch_attempts INTEGER`;
  yield* sql`ALTER TABLE fork_dream_reviews ADD COLUMN launch_after TEXT`;
  yield* sql`ALTER TABLE fork_dream_reviews ADD COLUMN reviewed_ids_json TEXT`;
  yield* sql`ALTER TABLE fork_memories ADD COLUMN dream_offered_revision INTEGER`;
  yield* sql`ALTER TABLE fork_memories ADD COLUMN dream_offered_at TEXT`;
  yield* sql`ALTER TABLE fork_memories ADD COLUMN dream_reviewed_revision INTEGER`;
  yield* sql`ALTER TABLE fork_memories ADD COLUMN dream_reviewed_at TEXT`;
});
