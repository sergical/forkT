import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE fork_dream_reviews ADD COLUMN memory_scope TEXT`;
  yield* sql`ALTER TABLE fork_dream_requests ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE TABLE fork_dream_pending (
    coordinator_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, completed_at TEXT NOT NULL, due_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX fork_dream_pending_due ON fork_dream_pending(due_at)`;
  // Only live completions enqueue a review. Opening an existing profile does not launch historical work.
  yield* sql`CREATE TRIGGER fork_dream_queue_completion AFTER UPDATE OF status ON orchestration_v2_projection_runs
    WHEN NEW.status = 'completed' AND OLD.status <> 'completed' AND NEW.completed_at IS NOT NULL
      AND NEW.thread_id NOT LIKE 'fork:dream:%'
    BEGIN
      INSERT INTO fork_dream_pending(coordinator_id,run_id,completed_at,due_at)
      SELECT c.thread_id, NEW.run_id, NEW.completed_at, strftime('%Y-%m-%dT%H:%M:%fZ',NEW.completed_at,'+30 minutes')
      FROM orchestration_v2_projection_threads t JOIN fork_coordinators c
        ON c.scope = CASE WHEN t.thread_id LIKE 'fork:global:%' THEN 'global' ELSE 'project:' || t.project_id END
      WHERE t.thread_id = NEW.thread_id AND t.deleted_at IS NULL AND c.project_id = t.project_id
        AND (c.scope <> 'global' OR c.thread_id = t.thread_id)
      ON CONFLICT(coordinator_id) DO UPDATE SET run_id=excluded.run_id,
        completed_at=excluded.completed_at, due_at=excluded.due_at
      WHERE excluded.completed_at >= fork_dream_pending.completed_at;
    END`;
});
