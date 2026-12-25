import { ForkDreamSuggestion } from "@t3tools/contracts/forkDream";
import { type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(ForkDreamSuggestion));

export const pendingDreamSuggestions = Effect.fn("fork.dream.pending")(function* (
  sql: SqlClient.SqlClient,
  scope?: ProjectId,
) {
  const rows = yield* sql<{ scope: ProjectId; threadId: ThreadId; position: number; item: string }>`
    SELECT COALESCE(d.memory_scope,d.project_id) AS scope, d.thread_id AS threadId,
      s.key AS position, s.value AS item
    FROM fork_dream_reviews d
    JOIN orchestration_v2_projection_threads t ON t.thread_id=d.thread_id AND t.project_id=d.project_id
    JOIN json_each(CASE WHEN json_valid(d.suggestions_json) THEN d.suggestions_json END) s ON s.type='object'
    LEFT JOIN fork_memories m ON m.scope='project:' || COALESCE(d.memory_scope,d.project_id)
      AND m.memory_id=json_extract(s.value,'$.memoryId')
    WHERE t.deleted_at IS NULL AND json_extract(s.value,'$.status')='pending'
      AND COALESCE(m.revision,0)=json_extract(s.value,'$.expectedRevision')
      AND (${scope ?? null} IS NULL OR COALESCE(d.memory_scope,d.project_id)=${scope ?? null})
    ORDER BY d.rowid, s.key`;
  // Older reviews may contain entries this version cannot interpret. Leave those untouched.
  return rows.flatMap(({ item, ...row }) => {
    const suggestion = decode(item);
    return Option.isSome(suggestion) ? [{ ...row, suggestion: suggestion.value }] : [];
  });
});

const titleKey = (title: string) =>
  title.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

export function sameDreamSuggestion(a: ForkDreamSuggestion, b: ForkDreamSuggestion) {
  if (a.action !== b.action || a.expectedRevision !== b.expectedRevision) return false;
  if (a.action !== "new" && a.memoryId !== b.memoryId) return false;
  if (a.action === "retire") return true;
  if (a.proposed.kind === b.proposed.kind && a.proposed.body === b.proposed.body) return true;
  if (a.action !== "new") return false;
  return (
    (a.memoryId === b.memoryId || titleKey(a.proposed.title) === titleKey(b.proposed.title)) &&
    a.sources.some((s) =>
      b.sources.some((t) => s.threadId === t.threadId && s.messageId === t.messageId),
    )
  );
}
