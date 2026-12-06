import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Usage and code checks change often; keeping them out of payload_json keeps them out of revisions.
  yield* sql`ALTER TABLE fork_memories ADD COLUMN last_used_at TEXT`;
  yield* sql`ALTER TABLE fork_memories ADD COLUMN check_failed INTEGER NOT NULL DEFAULT 0`;
  // Usage was never tracked before, so existing notes start their 90 days now.
  yield* sql`UPDATE fork_memories SET last_used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE payload_json IS NOT NULL`;
  yield* sql`CREATE TABLE fork_memory_changes (
    change_id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    thread_id TEXT,
    scope TEXT NOT NULL,
    memory_id TEXT NOT NULL,
    action TEXT NOT NULL,
    from_revision INTEGER NOT NULL,
    to_revision INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    undone_at TEXT
  )`;
  yield* sql`CREATE INDEX fork_memory_changes_batch ON fork_memory_changes(batch_id)`;
  yield* sql`CREATE INDEX fork_memory_changes_recent ON fork_memory_changes(created_at)`;
  yield* sql`CREATE TABLE fork_memory_capture_pending (
    run_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    completed_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at TEXT
  )`;
  yield* sql`CREATE INDEX fork_memory_capture_pending_due ON fork_memory_capture_pending(completed_at)`;
  // The statement that fires a trigger overrides OR IGNORE inside it, so skip queued runs explicitly.
  yield* sql`CREATE TRIGGER fork_memory_capture_queue AFTER UPDATE OF status ON orchestration_v2_projection_runs
    WHEN NEW.status = 'completed' AND OLD.status <> 'completed' AND NEW.completed_at IS NOT NULL
      AND NEW.thread_id NOT LIKE 'fork:dream:%'
    BEGIN
      INSERT INTO fork_memory_capture_pending(run_id, thread_id, completed_at)
      SELECT NEW.run_id, NEW.thread_id, NEW.completed_at
      FROM orchestration_v2_projection_threads t
      WHERE t.thread_id = NEW.thread_id AND t.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM fork_memory_capture_pending p WHERE p.run_id = NEW.run_id);
    END`;
  // Dream waits for several finished runs, not one.
  yield* sql`ALTER TABLE fork_dream_pending ADD COLUMN run_count INTEGER NOT NULL DEFAULT 1`;
  yield* sql`DROP TRIGGER fork_dream_queue_completion`;
  yield* sql`CREATE TRIGGER fork_dream_queue_completion AFTER UPDATE OF status ON orchestration_v2_projection_runs
    WHEN NEW.status = 'completed' AND OLD.status <> 'completed' AND NEW.completed_at IS NOT NULL
      AND NEW.thread_id NOT LIKE 'fork:dream:%'
    BEGIN
      INSERT INTO fork_dream_pending(coordinator_id,run_id,completed_at,due_at,run_count)
      SELECT c.thread_id, NEW.run_id, NEW.completed_at, strftime('%Y-%m-%dT%H:%M:%fZ',NEW.completed_at,'+30 minutes'), 1
      FROM orchestration_v2_projection_threads t JOIN fork_coordinators c
        ON c.scope = CASE WHEN t.thread_id LIKE 'fork:global:%' THEN 'global' ELSE 'project:' || t.project_id END
      WHERE t.thread_id = NEW.thread_id AND t.deleted_at IS NULL AND c.project_id = t.project_id
        AND (c.scope <> 'global' OR c.thread_id = t.thread_id)
      ON CONFLICT(coordinator_id) DO UPDATE SET run_id=excluded.run_id,
        completed_at=excluded.completed_at, due_at=excluded.due_at,
        run_count=fork_dream_pending.run_count + 1
      WHERE excluded.completed_at >= fork_dream_pending.completed_at;
    END`;
  yield* sql`ALTER TABLE fork_dream_reviews ADD COLUMN edits_json TEXT`;
});
