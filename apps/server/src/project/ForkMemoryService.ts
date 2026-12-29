import {
  MAIN_COORDINATOR_MEMORY_SCOPE,
  ForkMemory,
  ForkMemoryChange,
  ForkMemoryCitation,
  ForkMemoryError,
  ForkMemoryForgetInput,
  ForkMemoryIndexEntry,
  ForkMemoryIndexInput,
  ForkMemoryKey,
  ForkMemoryClientSaveInput,
  ForkMemorySearchInput,
  ForkMemorySource,
  ForkMemorySummary,
  type ForkMemoryChangesInput,
  type ForkMemoryCitationRef,
  type ForkMemoryOrigin,
  type ForkMemoryUndoInput,
  type ForkMemoryUndoResult,
} from "@t3tools/contracts/forkMemory";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  buildMemoryBrief,
  MEMORY_BRIEF_MAX_BYTES,
  type MemoryBriefEntry,
} from "./forkMemoryBrief.ts";

export class ForkMemoryService extends Context.Service<
  ForkMemoryService,
  {
    readonly get: (input: ForkMemoryKey) => Effect.Effect<ForkMemory | null, ForkMemoryError>;
    readonly search: (
      input: ForkMemorySearchInput,
    ) => Effect.Effect<ReadonlyArray<ForkMemorySummary>, ForkMemoryError>;
    /** Titles across personal memory and every live project, personal first, then by project. */
    readonly index: (
      input: ForkMemoryIndexInput,
    ) => Effect.Effect<ReadonlyArray<ForkMemoryIndexEntry>, ForkMemoryError>;
    readonly history: (
      input: ForkMemoryKey,
    ) => Effect.Effect<ReadonlyArray<ForkMemory>, ForkMemoryError>;
    readonly save: (
      input: ForkMemoryClientSaveInput,
      options?: SaveOptions,
    ) => Effect.Effect<ForkMemory, ForkMemoryError>;
    readonly undoReviewed: (commandId: string) => Effect.Effect<number | null, ForkMemoryError>;
    readonly saveReviewed: (
      input: ForkMemoryClientSaveInput,
      sources: ReadonlyArray<typeof ForkMemorySource.Type>,
    ) => Effect.Effect<ForkMemory, ForkMemoryError>;
    /** Records that an agent read these memories. */
    readonly touch: (keys: ReadonlyArray<ForkMemoryKey>) => Effect.Effect<void, ForkMemoryError>;
    /** Recent automatic writes, newest first. */
    readonly changes: (
      input: ForkMemoryChangesInput,
    ) => Effect.Effect<ReadonlyArray<ForkMemoryChange>, ForkMemoryError>;
    /** Restores the revision before each automatic write that nothing has changed since. */
    readonly undo: (
      input: ForkMemoryUndoInput,
    ) => Effect.Effect<ForkMemoryUndoResult, ForkMemoryError>;
    readonly matchesRevision: (
      key: ForkMemoryKey,
      expected: number,
    ) => Effect.Effect<boolean, ForkMemoryError>;
    readonly dreamMemories: (
      projectId: ProjectId,
      sources: ReadonlyArray<{ readonly text: string }>,
      maintenance?: boolean,
    ) => Effect.Effect<
      ReadonlyArray<
        Pick<ForkMemory, "id" | "kind" | "revision" | "title" | "body"> & { flagged?: true }
      >,
      ForkMemoryError
    >;
    readonly forget: (input: ForkMemoryForgetInput) => Effect.Effect<void, ForkMemoryError>;
    readonly brief: (input: BriefInput) => Effect.Effect<string, ForkMemoryError>;
  }
>()("t3/project/ForkMemoryService") {}

export interface SaveOptions {
  /** Source copies to reuse instead of rereading messages, such as a reviewed Dream snapshot. */
  readonly snapshotSources?: ReadonlyArray<typeof ForkMemorySource.Type>;
  /** The checkout that code citations resolve in; defaults to the project folder. */
  readonly checkoutRoot?: string;
  /** Marks the write as automatic and journals it so it can be undone. */
  readonly automatic?: {
    readonly origin: ForkMemoryOrigin;
    readonly batchId: string;
    readonly threadId: ThreadId | null;
  };
}

interface BriefInput {
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly query: string;
  readonly firstTurn?: boolean;
  readonly coordinatorScope?: "global" | "project";
  /** Notes shown in full to this thread's recent runs are not repeated on follow-ups. */
  readonly threadId?: ThreadId;
  readonly checkoutRoot?: string;
}

const FOLLOW_UP_NOTES = 3;
const RECENT_BRIEFS = 5;
const MAX_CITED_LINES = 80;

const MemoryRow = Schema.Struct({
  inactive: Schema.optionalKey(Schema.Number),
  payload: Schema.NullOr(Schema.fromJsonString(ForkMemory)),
  revision: Schema.Number,
  flagged: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});
const decodeCitations = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ForkMemoryCitation)),
);
const decodeChanges = Schema.decodeUnknownEffect(Schema.Array(ForkMemoryChange));
const withFlag = (row: typeof MemoryRow.Type) =>
  row.payload === null
    ? null
    : row.flagged
      ? { ...row.payload, flagged: true as const }
      : row.payload;
// Compare titles only in the all-scopes review index. A shared topic warrants a
// question, never a change to the notes or to another project's agent context.
const topicWords = (title: string) =>
  new Set(
    title
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu)
      ?.filter(
        (word) =>
          word.length >= 3 &&
          !/^(the|for|and|from|with|this|that|use|how|project|projects|decision|decisions|should|when|only|keep|main|coordinator|coordinators)$/.test(
            word,
          ),
      ),
  );

// Lists read these fields in SQL. Decoding whole payloads, with their source copies, on the server
// thread stalled every connection for the length of a 500-note index.
type ListedMemory = Pick<ForkMemory, "id" | "kind" | "title" | "revision" | "updatedAt">;
type IndexRow = ListedMemory &
  Pick<ForkMemory, "projectId"> & {
    readonly archived: number | null;
    readonly origin: ForkMemory["origin"] | null;
    readonly flagged: number | null;
    readonly inactive?: number;
    readonly body?: string | null;
  };

function decisionMatches(rows: ReadonlyArray<IndexRow>) {
  const live = rows.filter(
    (row) => !row.archived && !row.flagged && !row.inactive && row.projectId !== null,
  );
  const decisions = live
    .flatMap((note) =>
      note.projectId !== MAIN_COORDINATOR_MEMORY_SCOPE && note.kind === "decision"
        ? [{ note, words: topicWords(note.title) }]
        : [],
    )
    .sort((a, b) => b.note.updatedAt.localeCompare(a.note.updatedAt));
  const matches = new Map<string, NonNullable<ForkMemoryIndexEntry["newerDecision"]>>();
  for (const main of live) {
    if (main.projectId !== MAIN_COORDINATOR_MEMORY_SCOPE || main.kind === "preference") continue;
    const words = [...topicWords(main.title)];
    const newer = decisions.find(
      ({ note, words: other }) =>
        note.updatedAt > main.updatedAt &&
        note.body !== main.body &&
        (note.title.toLowerCase() === main.title.toLowerCase() ||
          words.filter((word) => other.has(word)).length >= 2),
    )?.note;
    if (newer?.projectId)
      matches.set(main.id, { projectId: newer.projectId, id: newer.id, revision: newer.revision });
  }
  return matches;
}

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(MemoryRow));
const decodeSources = Schema.decodeUnknownEffect(Schema.Array(ForkMemorySource));
const encodeMemory = Schema.encodeEffect(Schema.fromJsonString(ForkMemory));
const decodeSave = Schema.decodeEffect(ForkMemoryClientSaveInput);
const BriefReferences = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      ...ForkMemoryKey.fields,
      revision: ForkMemory.fields.revision,
      indexScope: Schema.optionalKey(ProjectId),
      view: Schema.optionalKey(Schema.Literals(["title", "summary"])),
    }),
  ),
);
const encodeMemoryIds = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(ForkMemory.fields.id)),
);
const encodeReferences = Schema.encodeEffect(BriefReferences);
const decodeBriefRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      projectId: ProjectId,
      references: BriefReferences,
    }),
  ),
);
const isMemoryError = Schema.is(ForkMemoryError);
const scopeOf = (projectId: ForkMemoryKey["projectId"]) =>
  projectId === null ? "personal" : `project:${projectId}`;
const projectOfScope = (scope: string) =>
  scope === "personal" ? null : ProjectId.make(scope.slice("project:".length));
const collapse = (text: string) => text.replace(/\s+/gu, " ").trim();
const sameCitation = (a: ForkMemoryCitationRef, b: ForkMemoryCitationRef) =>
  a.path === b.path &&
  a.startLine === b.startLine &&
  a.endLine === b.endLine &&
  a.commit === b.commit;
const traceScope = (projectId: ForkMemoryKey["projectId"]) =>
  projectId === null
    ? "personal"
    : projectId === MAIN_COORDINATOR_MEMORY_SCOPE
      ? "main"
      : "project";
const memoryOperation = (
  operation: "search_memory" | "upsert_memory" | "delete_memory",
  projectId: ForkMemoryKey["projectId"],
) => ({
  "sentry.op": "gen_ai.memory.client",
  "gen_ai.operation.name": operation,
  "gen_ai.memory.store.id": hashTelemetryId(scopeOf(projectId)),
  "fork.memory.scope": traceScope(projectId),
});
const DECISION_EXCERPT_CHARS = 160;
function decisionSummary(excerpt: string) {
  const characters = [...excerpt];
  const line = characters.slice(0, DECISION_EXCERPT_CHARS).join("").replace(/\s+/gu, " ").trim();
  return characters.length > DECISION_EXCERPT_CHARS ? line + "…" : line;
}

const versionRef = ({
  projectId,
  id,
  revision,
}: Pick<ForkMemory, "projectId" | "id" | "revision">) =>
  hashTelemetryId(JSON.stringify([projectId, id, revision]));
const storageError = (cause: unknown) =>
  isMemoryError(cause) ? cause : new ForkMemoryError({ reason: "storage", cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const projectRoot = (projectId: ForkMemoryKey["projectId"]) =>
    projectId === null || projectId === MAIN_COORDINATOR_MEMORY_SCOPE
      ? Effect.void
      : sql<{
          root: string;
        }>`SELECT workspace_root AS root FROM projection_projects WHERE project_id = ${projectId}`.pipe(
          Effect.map((rows) => rows[0]?.root),
        );

  const relativeInside = (ref: Pick<ForkMemoryCitationRef, "path">) => {
    const normalized = path.normalize(ref.path);
    return path.isAbsolute(normalized) ||
      normalized === ".." ||
      normalized.startsWith(`..${path.sep}`)
      ? null
      : normalized;
  };

  /** Reads a checkout file, or null when it is missing or a link resolves outside the checkout. */
  const readInside = Effect.fn("ForkMemoryService.readInside")(
    function* (root: string, relative: string) {
      const realRoot = yield* fs.realPath(root);
      const real = yield* fs.realPath(path.join(root, relative));
      if (!real.startsWith(realRoot + path.sep)) return null;
      return yield* fs.readFileString(real);
    },
    Effect.orElseSucceed(() => null),
  );

  /** Reads the cited lines at the cited commit, or in the checkout without one; null when gone. */
  const readCited = Effect.fn("ForkMemoryService.readCited")(function* (
    root: string,
    ref: ForkMemoryCitationRef,
  ) {
    const relative = relativeInside(ref);
    if (relative === null) return yield* new ForkMemoryError({ reason: "invalid" });
    const content =
      ref.commit === undefined
        ? yield* readInside(root, relative)
        : yield* spawner
            .string(
              ChildProcess.make(
                "git",
                // "./" resolves from the project root, which may be a folder inside the repository.
                [
                  "show",
                  "--end-of-options",
                  `${ref.commit}:./${relative.split(path.sep).join("/")}`,
                ],
                { cwd: root },
              ),
            )
            .pipe(
              Effect.map((output) => (output === "" ? null : output)),
              Effect.orElseSucceed(() => null),
            );
    if (content === null) return null;
    const lines = content.split("\n");
    if (ref.endLine > lines.length) return null;
    return lines.slice(ref.startLine - 1, ref.endLine).join("\n");
  });

  const verifyCitations = Effect.fn("fork.memory.verifyCitations")(function* (
    projectId: ForkMemoryKey["projectId"],
    checkoutRoot: string | undefined,
  ) {
    const projectDirectory = yield* projectRoot(projectId);
    const root = checkoutRoot ?? projectDirectory;
    // The shared flag follows the project's own checkout; a worktree on another branch only filters its own brief.
    const sharedCheckout = root === projectDirectory;
    const scope = scopeOf(projectId);
    const rows = yield* sql<{ id: string; citations: string; flagged: number }>`
      SELECT memory_id AS id, json_extract(payload_json, '$.citations') AS citations, check_failed AS flagged
      FROM fork_memories WHERE scope = ${scope} AND payload_json IS NOT NULL
        AND json_extract(payload_json, '$.archived') IS NOT 1
        AND json_array_length(json_extract(payload_json, '$.citations')) > 0`;
    const failed = new Set<string>();
    const files = new Map<string, string | null>();
    for (const row of rows) {
      if (root === undefined) {
        if (row.flagged) failed.add(row.id);
        continue;
      }
      const citations = yield* decodeCitations(row.citations);
      let holds = true;
      for (const citation of citations) {
        const relative = relativeInside(citation);
        let content = relative === null ? null : files.get(relative);
        if (relative !== null && content === undefined) {
          content = yield* readInside(root, relative);
          files.set(relative, content);
        }
        // Lines may move; the cited text only has to still exist in the file.
        if (content == null || !collapse(content).includes(collapse(citation.text))) {
          holds = false;
          break;
        }
      }
      if (!holds) failed.add(row.id);
      if (sharedCheckout && holds === Boolean(row.flagged))
        yield* sql`UPDATE fork_memories SET check_failed = ${holds ? 0 : 1} WHERE scope = ${scope} AND memory_id = ${row.id}`;
    }
    yield* Effect.annotateCurrentSpan({
      "fork.memory.cited_count": rows.length,
      "fork.memory.flagged_count": failed.size,
    });
    return failed;
  });

  const checkProject = Effect.fn("ForkMemoryService.checkProject")(function* (
    projectId: ForkMemoryKey["projectId"],
  ) {
    if (projectId === null || projectId === MAIN_COORDINATOR_MEMORY_SCOPE) return;
    const rows =
      yield* sql`SELECT project_id FROM projection_projects WHERE project_id = ${projectId} AND deleted_at IS NULL`;
    if (rows.length === 0) return yield* new ForkMemoryError({ reason: "not_found" });
  });

  const read = Effect.fn("ForkMemoryService.read")(function* (input: ForkMemoryKey) {
    const rows = yield* sql`
      SELECT payload_json AS payload, revision, check_failed AS flagged FROM fork_memories
      WHERE scope = ${scopeOf(input.projectId)} AND memory_id = ${input.id}
    `.pipe(Effect.flatMap(decodeRows));
    return rows[0];
  });

  const get = Effect.fn("search_memory")(function* (input: ForkMemoryKey) {
    yield* Effect.annotateCurrentSpan(memoryOperation("search_memory", input.projectId));
    yield* checkProject(input.projectId);
    const row = yield* read(input);
    const memory = row === undefined ? null : withFlag(row);
    yield* Effect.annotateCurrentSpan({
      "gen_ai.memory.record.count": memory === null ? 0 : 1,
      "fork.memory.found": memory !== null,
      ...(memory && {
        "fork.memory.version_ref": versionRef(memory),
        "fork.memory.revision": memory.revision,
        "fork.memory.source_count": memory.sources.length,
      }),
    });
    return memory;
  }, Effect.mapError(storageError));

  const searchEntries = Effect.fn("ForkMemoryService.searchEntries")(function* (
    input: ForkMemorySearchInput,
  ) {
    yield* checkProject(input.projectId);
    const scope = scopeOf(input.projectId);
    const terms = input.query.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 12) ?? [];
    if (input.query.trim() !== "" && terms.length === 0) return [];
    const match = terms.map((term) => `"${term}"`).join(" OR ");
    const fields = sql`m.memory_id AS id, m.revision, json_extract(m.payload_json, '$.kind') AS kind,
      json_extract(m.payload_json, '$.title') AS title, json_extract(m.payload_json, '$.body') AS body,
      json_extract(m.payload_json, '$.updatedAt') AS updatedAt`;
    const rows = yield* match === ""
      ? sql<ListedMemory & Pick<ForkMemory, "body">>`
          SELECT ${fields} FROM fork_memories m
          WHERE m.scope = ${scope} AND m.payload_json IS NOT NULL AND json_extract(m.payload_json, '$.archived') IS NOT 1
          ORDER BY json_extract(m.payload_json, '$.updatedAt') DESC, m.memory_id LIMIT 100
        `
      : sql<ListedMemory & Pick<ForkMemory, "body">>`
          SELECT ${fields} FROM fork_memory_search s
          JOIN fork_memories m ON m.scope = s.scope AND m.memory_id = s.memory_id
          WHERE fork_memory_search MATCH ${match} AND s.scope = ${scope} AND m.payload_json IS NOT NULL AND json_extract(m.payload_json, '$.archived') IS NOT 1
          ORDER BY rank, m.memory_id LIMIT 20
        `;
    return rows.map((row) => ({ ...row, projectId: input.projectId }));
  }, Effect.mapError(storageError));

  const decisionPage = Effect.fn("ForkMemoryService.decisionPage")(function* (
    projectId: ForkMemoryKey["projectId"],
    after: string,
    limit: number,
  ) {
    const rows = yield* sql<Omit<ForkMemorySummary, "projectId" | "kind">>`
      SELECT memory_id AS id, revision, json_extract(payload_json, '$.title') AS title,
        substr(json_extract(payload_json, '$.body'), 1, ${DECISION_EXCERPT_CHARS + 1}) AS excerpt, json_extract(payload_json, '$.updatedAt') AS updatedAt
      FROM fork_memories WHERE scope = ${scopeOf(projectId)} AND memory_id > ${after}
        AND json_extract(payload_json, '$.kind') = 'decision'
        AND json_extract(payload_json, '$.archived') IS NOT 1
      ORDER BY memory_id LIMIT ${limit}`;
    return rows.map((row) => ({ ...row, projectId, kind: "decision" as const }));
  });

  const search = Effect.fn("search_memory")(function* (input: ForkMemorySearchInput) {
    yield* Effect.annotateCurrentSpan(memoryOperation("search_memory", input.projectId));
    if (input.afterDecisionId !== undefined) {
      if (input.query !== "") return yield* new ForkMemoryError({ reason: "invalid" });
      yield* checkProject(input.projectId);
      return yield* decisionPage(input.projectId, input.afterDecisionId, 100);
    }
    const entries = yield* searchEntries(input);
    yield* Effect.annotateCurrentSpan({
      "fork.memory.result_count": entries.length,
      "gen_ai.memory.record.count": entries.length,
    });
    return entries.map(({ projectId, id, kind, title, body, revision, updatedAt }) => ({
      projectId,
      id,
      kind,
      title,
      excerpt: body.slice(0, 300),
      revision,
      updatedAt,
    }));
  }, Effect.mapError(storageError));

  const index = Effect.fn("ForkMemoryService.index")(function* (input: ForkMemoryIndexInput) {
    yield* Effect.annotateCurrentSpan("fork.memory.scope", "all");
    const terms = input.query.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 12) ?? [];
    if (input.query.trim() !== "" && terms.length === 0) {
      yield* Effect.annotateCurrentSpan("fork.memory.result_count", 0);
      return [];
    }
    // Prefix terms, all required: the palette searches as the user types.
    const match = terms.map((term) => `"${term}"*`).join(" AND ");
    // A deleted project's memories stay hidden, as `checkProject` hides them per scope.
    const main = scopeOf(MAIN_COORDINATOR_MEMORY_SCOPE);
    const fields = sql`json_extract(m.payload_json, '$.projectId') AS projectId, m.memory_id AS id,
      json_extract(m.payload_json, '$.kind') AS kind, json_extract(m.payload_json, '$.title') AS title,
      m.revision, json_extract(m.payload_json, '$.updatedAt') AS updatedAt,
      json_extract(m.payload_json, '$.archived') AS archived,
      json_extract(m.payload_json, '$.origin') AS origin, m.check_failed AS flagged`;
    const rows = yield* match === ""
      ? sql<IndexRow>`
          SELECT ${fields}, p.archived_at IS NOT NULL AS inactive,
            CASE WHEN m.scope = ${main} OR json_extract(m.payload_json, '$.kind') = 'decision'
              THEN json_extract(m.payload_json, '$.body') END AS body
          FROM fork_memories m
          LEFT JOIN projection_projects p ON p.project_id = substr(m.scope, 9)
          WHERE m.payload_json IS NOT NULL
            AND (m.scope IN ('personal', ${main}) OR (p.project_id IS NOT NULL AND p.deleted_at IS NULL))
          ORDER BY m.scope <> 'personal', m.scope,
            json_extract(m.payload_json, '$.updatedAt') DESC, m.memory_id
          LIMIT 500
        `
      : sql<IndexRow>`
          SELECT ${fields} FROM fork_memory_search s
          JOIN fork_memories m ON m.scope = s.scope AND m.memory_id = s.memory_id
          LEFT JOIN projection_projects p ON p.project_id = substr(m.scope, 9)
          WHERE fork_memory_search MATCH ${match} AND m.payload_json IS NOT NULL
            AND (m.scope IN ('personal', ${main}) OR (p.project_id IS NOT NULL AND p.deleted_at IS NULL))
          ORDER BY m.scope <> 'personal', m.scope,
            bm25(fork_memory_search, 0, 0, 10.0, 1.0), m.memory_id
          LIMIT 50
        `;
    const matches = match === "" ? decisionMatches(rows) : undefined;
    const entries = rows.map((row) => ({
      ...(row.projectId === MAIN_COORDINATOR_MEMORY_SCOPE && matches?.has(row.id)
        ? { newerDecision: matches.get(row.id)! }
        : {}),
      ...(row.archived && { archived: true }),
      ...(row.origin && { origin: row.origin }),
      ...(row.flagged && !row.archived && { flagged: true }),
      projectId: row.projectId,
      id: row.id,
      kind: row.kind,
      title: row.title,
      revision: row.revision,
      updatedAt: row.updatedAt,
    }));
    yield* Effect.annotateCurrentSpan("fork.memory.result_count", entries.length);
    return entries;
  }, Effect.mapError(storageError));

  const history = Effect.fn("fork.memory.history")(function* (input: ForkMemoryKey) {
    yield* Effect.annotateCurrentSpan("fork.memory.scope", traceScope(input.projectId));
    yield* checkProject(input.projectId);
    const rows = yield* sql`
      SELECT payload_json AS payload, revision FROM fork_memory_revisions
      WHERE scope = ${scopeOf(input.projectId)} AND memory_id = ${input.id}
      ORDER BY revision DESC LIMIT 100
    `.pipe(Effect.flatMap(decodeRows));
    const entries = rows.flatMap((row) => (row.payload === null ? [] : [row.payload]));
    yield* Effect.annotateCurrentSpan("fork.memory.result_count", entries.length);
    return entries;
  }, Effect.mapError(storageError));

  const touchRefs = Effect.fn("ForkMemoryService.touchRefs")(function* (
    keys: ReadonlyArray<ForkMemoryKey>,
  ) {
    if (keys.length === 0) return;
    const now = DateTime.formatIso(yield* DateTime.now);
    for (const key of keys) {
      yield* sql`UPDATE fork_memories SET last_used_at = ${now} WHERE scope = ${scopeOf(key.projectId)} AND memory_id = ${key.id}`;
    }
  });

  const recentlyShown = Effect.fn("ForkMemoryService.recentlyShown")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const rows = yield* sql`
      SELECT b.project_id AS projectId, b.references_json AS "references" FROM fork_memory_briefs b
      JOIN orchestration_v2_projection_runs r ON r.run_id = b.run_id
      WHERE r.thread_id = ${threadId} AND b.run_id <> ${runId}
      ORDER BY r.ordinal DESC LIMIT ${RECENT_BRIEFS}`.pipe(Effect.flatMap(decodeBriefRows));
    return new Set(
      rows.flatMap((row) =>
        row.references.flatMap((ref) =>
          ref.view === undefined ? [JSON.stringify([ref.projectId, ref.id])] : [],
        ),
      ),
    );
  });

  const brief = Effect.fn("search_memory")(function* (input: BriefInput) {
    const scope =
      input.coordinatorScope === "global" ? MAIN_COORDINATOR_MEMORY_SCOPE : input.projectId;
    yield* Effect.annotateCurrentSpan({
      ...memoryOperation("search_memory", scope),
      "fork.run.ref": hashTelemetryId(input.runId),
    });
    yield* checkProject(input.projectId);
    // File reads stay outside the write transaction.
    const flagged = yield* verifyCitations(
      scope,
      scope === MAIN_COORDINATOR_MEMORY_SCOPE ? undefined : input.checkoutRoot,
    );
    const { selection, reused } = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* checkProject(input.projectId);
        const receipts = yield* sql`
        SELECT project_id AS projectId, references_json AS "references"
        FROM fork_memory_briefs WHERE run_id = ${input.runId}
      `.pipe(Effect.flatMap(decodeBriefRows));
        const receipt = receipts[0];
        if (receipt && receipt.projectId !== input.projectId) {
          return yield* new ForkMemoryError({ reason: "invalid" });
        }
        if (receipt) {
          const encoded = yield* encodeReferences(receipt.references);
          const entries = yield* sql<
            Omit<MemoryBriefEntry, "body" | "summary"> & {
              body: string | null;
              excerpt: string | null;
            }
          >`
            SELECT json_extract(ref.value, '$.projectId') AS projectId, r.memory_id AS id, r.revision,
              json_extract(r.payload_json, '$.title') AS title, json_extract(r.payload_json, '$.kind') AS kind,
              CASE WHEN json_extract(ref.value, '$.view') IS NULL THEN json_extract(r.payload_json, '$.body') END AS body,
              CASE WHEN json_extract(ref.value, '$.view') = 'summary' THEN substr(json_extract(r.payload_json, '$.body'),1,${DECISION_EXCERPT_CHARS + 1}) END AS excerpt
            FROM json_each(${encoded}) AS ref
            JOIN fork_memory_revisions r ON r.scope = COALESCE('project:' || json_extract(ref.value, '$.projectId'), 'personal')
              AND r.memory_id = json_extract(ref.value, '$.id') AND r.revision = json_extract(ref.value, '$.revision')
            JOIN fork_memories m ON m.scope = r.scope AND m.memory_id = r.memory_id
            WHERE m.payload_json IS NOT NULL AND json_extract(m.payload_json, '$.archived') IS NOT 1
            ORDER BY ref.key`;
          const selection = buildMemoryBrief(
            entries
              .filter((entry) => !flagged.has(entry.id))
              .map(({ body, excerpt, ...entry }) => ({
                ...entry,
                ...(body !== null && { body }),
                ...(excerpt !== null && { summary: decisionSummary(excerpt) }),
              })),
            receipt.references[0]?.indexScope,
          );
          return { selection, reused: true };
        }
        const personal = (yield* searchEntries({ projectId: null, query: "" }))
          .filter((entry) => entry.kind === "preference")
          .slice(0, 3);
        const matches = (yield* searchEntries({
          projectId: scope,
          query: input.query.slice(0, 500),
        })).filter((entry) => !flagged.has(entry.id));
        // A follow-up already has the earlier notes in its context; add only a few new ones.
        const shown =
          input.firstTurn || input.threadId === undefined
            ? undefined
            : yield* recentlyShown(input.threadId, input.runId);
        const relevant =
          shown === undefined
            ? matches
            : matches
                .filter((entry) => !shown.has(JSON.stringify([entry.projectId, entry.id])))
                .slice(0, FOLLOW_UP_NOTES);
        // Even the shortest [id,title] row takes at least eight bytes.
        const index = (yield* decisionPage(
          scope,
          "",
          Math.ceil(MEMORY_BRIEF_MAX_BYTES / 8),
        )).filter((row) => !flagged.has(row.id));
        // Keep the strongest hit in full, fit the index, then expand other matches with the space left.
        const entries = [
          ...personal,
          ...relevant.slice(0, 1),
          ...index,
          ...relevant.slice(1),
          ...index.map((row) => ({ ...row, summary: decisionSummary(row.excerpt) })),
        ];
        const selection = buildMemoryBrief(entries, scope);
        const [first, ...rest] = selection.references;
        const encoded = yield* encodeReferences(
          first ? [{ ...first, indexScope: scope }, ...rest] : selection.references,
        );
        yield* sql`INSERT INTO fork_memory_briefs (run_id, project_id, references_json) VALUES (${input.runId}, ${input.projectId}, ${encoded})`;
        yield* touchRefs(selection.references.filter((ref) => ref.view === undefined));
        return { selection, reused: false };
      }),
    );
    yield* Effect.annotateCurrentSpan({
      "fork.memory.receipt_reused": reused,
      "fork.memory.selected_version_refs": selection.references.map(versionRef),
      "fork.memory.selected_count": selection.references.length,
      "gen_ai.memory.record.count": selection.references.length,
      "fork.memory.personal_selected_count": selection.references.filter(
        (ref) => ref.projectId === null,
      ).length,
    });
    return selection.text;
  }, Effect.mapError(storageError));

  /** Callers hold the transaction and have checked the base revision. */
  const writeRevision = Effect.fn("ForkMemoryService.writeRevision")(function* (
    memory: ForkMemory,
    commandId: string,
  ) {
    const scope = scopeOf(memory.projectId);
    const payload = yield* encodeMemory(memory);
    yield* sql`
      INSERT INTO fork_memories (scope, memory_id, revision, payload_json)
      VALUES (${scope}, ${memory.id}, ${memory.revision}, ${payload})
      ON CONFLICT (scope, memory_id) DO UPDATE SET revision = excluded.revision, payload_json = excluded.payload_json, check_failed = 0
    `;
    yield* sql`
      INSERT INTO fork_memory_revisions (scope, memory_id, revision, command_id, payload_json)
      VALUES (${scope}, ${memory.id}, ${memory.revision}, ${commandId}, ${payload})
    `;
    yield* sql`DELETE FROM fork_memory_search WHERE scope = ${scope} AND memory_id = ${memory.id}`;
    yield* sql`INSERT INTO fork_memory_search (scope, memory_id, title, body) VALUES (${scope}, ${memory.id}, ${memory.title}, ${memory.body})`;
  });

  const journal = Effect.fn("ForkMemoryService.journal")(function* (
    automatic: NonNullable<SaveOptions["automatic"]>,
    memory: ForkMemory,
    action: ForkMemoryChange["action"],
    commandId: string,
  ) {
    yield* sql`INSERT INTO fork_memory_changes
      (change_id, batch_id, origin, thread_id, scope, memory_id, action, from_revision, to_revision, created_at)
      VALUES (${commandId}, ${automatic.batchId}, ${automatic.origin}, ${automatic.threadId},
        ${scopeOf(memory.projectId)}, ${memory.id}, ${action}, ${memory.revision - 1}, ${memory.revision}, ${memory.updatedAt})`;
  });

  const save = Effect.fn("upsert_memory")(function* (
    raw: ForkMemoryClientSaveInput,
    options: SaveOptions = {},
  ) {
    const input = yield* decodeSave(raw).pipe(
      Effect.mapError((cause) => new ForkMemoryError({ reason: "invalid", cause })),
    );
    yield* Effect.annotateCurrentSpan(memoryOperation("upsert_memory", input.projectId));
    for (const ref of input.citations ?? []) {
      if (ref.endLine < ref.startLine || ref.endLine - ref.startLine >= MAX_CITED_LINES)
        return yield* new ForkMemoryError({ reason: "invalid" });
    }
    const root =
      input.citations === undefined || input.citations.length === 0
        ? undefined
        : (options.checkoutRoot ?? (yield* projectRoot(input.projectId)));
    const { memory, replayed } = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* checkProject(input.projectId);
        const current = yield* read(input);
        if (current?.payload === null) return yield* new ForkMemoryError({ reason: "forgotten" });
        const previous = yield* sql`
        SELECT payload_json AS payload, revision FROM fork_memory_revisions WHERE command_id = ${input.commandId}
      `.pipe(Effect.flatMap(decodeRows));
        const receipt = previous[0]?.payload;
        if (receipt !== undefined && receipt !== null) {
          if (
            receipt.id !== input.id ||
            receipt.projectId !== input.projectId ||
            receipt.revision !== input.expectedRevision + 1 ||
            (input.archived !== undefined && !!receipt.archived !== input.archived) ||
            receipt.kind !== input.kind ||
            receipt.title !== input.title ||
            receipt.body !== input.body ||
            receipt.reason !== input.reason ||
            receipt.sources.length !== input.sources.length ||
            receipt.sources.some(
              (source, index) =>
                source.threadId !== input.sources[index]?.threadId ||
                source.messageId !== input.sources[index]?.messageId,
            )
          ) {
            return yield* new ForkMemoryError({ reason: "invalid" });
          }
          return { memory: receipt, replayed: true };
        }
        if ((current?.revision ?? 0) !== input.expectedRevision) {
          return yield* new ForkMemoryError({ reason: "conflict" });
        }
        if (input.reviewedDecision) {
          const ref = input.reviewedDecision;
          const decision = yield* read(ref);
          const active = yield* sql`SELECT 1 FROM projection_projects
            WHERE project_id = ${ref.projectId} AND deleted_at IS NULL AND archived_at IS NULL`;
          if (
            input.projectId !== MAIN_COORDINATOR_MEMORY_SCOPE ||
            !active.length ||
            decision?.payload?.kind !== "decision" ||
            decision.payload.archived ||
            decision.flagged ||
            decision.revision !== ref.revision
          ) {
            return yield* new ForkMemoryError({ reason: "conflict" });
          }
        }
        if (input.expectedRevision === 0) {
          const duplicates = yield* sql`
            SELECT 1 FROM fork_memories
            WHERE scope = ${scopeOf(input.projectId)}
              AND json_extract(payload_json, '$.archived') IS NOT 1
              AND json_extract(payload_json, '$.kind') = ${input.kind}
              AND json_extract(payload_json, '$.title') = ${input.title}
              AND json_extract(payload_json, '$.body') = ${input.body}
            LIMIT 1`;
          if (duplicates.length) return yield* new ForkMemoryError({ reason: "conflict" });
        }
        const sources: Array<typeof ForkMemorySource.Type> = [];
        for (const ref of input.sources) {
          const retained = (options.snapshotSources ?? current?.payload?.sources)?.find(
            (source) => source.threadId === ref.threadId && source.messageId === ref.messageId,
          );
          if (retained !== undefined) {
            sources.push(retained);
            continue;
          }
          const rows = yield* sql`
          SELECT m.thread_id AS threadId, m.message_id AS messageId, substr(json_extract(m.payload_json, '$.text'), 1, 4000) AS text
          FROM orchestration_v2_projection_messages m
          JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
          WHERE m.message_id = ${ref.messageId} AND m.thread_id = ${ref.threadId}
            AND m.streaming = 0 AND t.deleted_at IS NULL
            AND json_type(m.payload_json, '$.text') = 'text'
            AND (
              ${input.projectId} IS NULL
              OR (${input.projectId} = ${MAIN_COORDINATOR_MEMORY_SCOPE} AND t.thread_id LIKE 'fork:global:%')
              OR (${input.projectId} <> ${MAIN_COORDINATOR_MEMORY_SCOPE} AND t.project_id = ${input.projectId}
                AND t.thread_id NOT LIKE 'fork:global:%')
            )
        `.pipe(Effect.flatMap(decodeSources));
          const source = rows[0];
          if (source === undefined)
            return yield* new ForkMemoryError({ reason: "source_unavailable" });
          sources.push(source);
        }
        const citations: Array<ForkMemoryCitation> = [];
        for (const ref of input.citations ?? []) {
          // A flagged excerpt no longer matches the code, so it is read again.
          const retained = current?.flagged
            ? undefined
            : current?.payload?.citations?.find((citation) => sameCitation(citation, ref));
          if (retained !== undefined) {
            citations.push(retained);
            continue;
          }
          const text = root === undefined ? null : yield* readCited(root, ref);
          if (text === null) return yield* new ForkMemoryError({ reason: "source_unavailable" });
          citations.push({ ...ref, text });
        }
        const memory: ForkMemory = {
          ...((input.archived ?? current?.payload?.archived) && { archived: true }),
          projectId: input.projectId,
          id: input.id,
          kind: input.kind,
          title: input.title,
          body: input.body,
          revision: input.expectedRevision + 1,
          reason: input.reason,
          sources,
          ...(citations.length > 0 && { citations }),
          ...(options.automatic && { origin: options.automatic.origin }),
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        };
        yield* writeRevision(memory, input.commandId);
        if (options.automatic) {
          const action =
            current === undefined
              ? "add"
              : memory.archived && !current.payload?.archived
                ? "archive"
                : "update";
          yield* journal(options.automatic, memory, action, input.commandId);
        }
        return { memory, replayed: false };
      }),
    );
    yield* Effect.annotateCurrentSpan({
      "fork.memory.replayed": replayed,
      "fork.memory.version_ref": versionRef(memory),
      "fork.memory.revision": memory.revision,
      "fork.memory.source_count": memory.sources.length,
      "fork.memory.citation_count": memory.citations?.length ?? 0,
      "fork.memory.kind": memory.kind,
      ...(options.automatic && { "fork.memory.origin": options.automatic.origin }),
    });
    return memory;
  }, Effect.mapError(storageError));

  const forget = Effect.fn("delete_memory")(function* (input: ForkMemoryForgetInput) {
    yield* Effect.annotateCurrentSpan(memoryOperation("delete_memory", input.projectId));
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* checkProject(input.projectId);
        const current = yield* read(input);
        if (current === undefined) return yield* new ForkMemoryError({ reason: "not_found" });
        if (current.revision !== input.expectedRevision)
          return yield* new ForkMemoryError({ reason: "conflict" });
        const scope = scopeOf(input.projectId);
        yield* sql`UPDATE fork_memories SET payload_json = NULL WHERE scope = ${scope} AND memory_id = ${input.id}`;
        yield* sql`DELETE FROM fork_memory_revisions WHERE scope = ${scope} AND memory_id = ${input.id}`;
        yield* sql`DELETE FROM fork_memory_search WHERE scope = ${scope} AND memory_id = ${input.id}`;
        yield* sql`DELETE FROM fork_memory_changes WHERE scope = ${scope} AND memory_id = ${input.id}`;
      }),
    );
  }, Effect.mapError(storageError));

  const touch = Effect.fn("fork.memory.touch")(touchRefs, Effect.mapError(storageError));

  const changes = Effect.fn("fork.memory.changes")(function* (input: ForkMemoryChangesInput) {
    const batch = input.batchId ?? null;
    const noteScope = input.memory ? scopeOf(input.memory.projectId) : null;
    const noteId = input.memory?.id ?? null;
    const rows = yield* sql`
      SELECT c.change_id AS changeId, c.batch_id AS batchId, c.origin, c.thread_id AS threadId,
        CASE WHEN c.scope = 'personal' THEN NULL ELSE substr(c.scope, 9) END AS projectId,
        c.memory_id AS id, json_extract(m.payload_json, '$.title') AS title, c.action,
        c.from_revision AS fromRevision, c.to_revision AS toRevision, c.created_at AS createdAt,
        c.undone_at IS NOT NULL AS undone
      FROM fork_memory_changes c
      JOIN fork_memories m ON m.scope = c.scope AND m.memory_id = c.memory_id
      LEFT JOIN projection_projects p ON p.project_id = substr(c.scope, 9)
      WHERE m.payload_json IS NOT NULL AND (${batch} IS NULL OR c.batch_id = ${batch})
        AND (${noteId} IS NULL OR (c.scope = ${noteScope} AND c.memory_id = ${noteId}))
        AND (c.scope IN ('personal', ${scopeOf(MAIN_COORDINATOR_MEMORY_SCOPE)}) OR (p.project_id IS NOT NULL AND p.deleted_at IS NULL))
      ORDER BY c.created_at DESC, c.rowid DESC LIMIT 100`;
    return yield* decodeChanges(rows.map((row) => ({ ...row, undone: Boolean(row.undone) })));
  }, Effect.mapError(storageError));

  const restoreRevision = Effect.fn("fork.memory.restoreRevision")(function* (
    row: {
      change_id: string;
      scope: string;
      memory_id: string;
      origin?: string;
      from_revision: number;
      to_revision: number;
    },
    now: string,
  ) {
    const projectId = projectOfScope(row.scope);
    yield* checkProject(projectId);
    const current = yield* read({ projectId, id: row.memory_id });
    if (!current?.payload || current.revision !== row.to_revision) {
      return null;
    }
    const [before] =
      row.from_revision === 0
        ? []
        : yield* sql`SELECT payload_json AS payload, revision FROM fork_memory_revisions
                  WHERE scope = ${row.scope} AND memory_id = ${row.memory_id} AND revision = ${row.from_revision}`.pipe(
            Effect.flatMap(decodeRows),
          );
    const base = before?.payload ?? { ...current.payload, archived: true as const };
    const { origin: _origin, archived: _archived, ...rest } = base;
    yield* writeRevision(
      {
        ...rest,
        ...(base.archived && { archived: true }),
        revision: current.revision + 1,
        reason: row.origin ? `Undid an automatic ${row.origin} change.` : "Undid a Dream decision.",
        updatedAt: now,
      },
      `undo:${row.change_id}`,
    );

    return current.revision + 1;
  });
  const undoReviewed = Effect.fn("fork.memory.undoReviewed")(function* (commandId: string) {
    const [row] = yield* sql<{
      change_id: string;
      scope: string;
      memory_id: string;
      from_revision: number;
      to_revision: number;
    }>`
      SELECT command_id AS change_id, scope, memory_id, revision-1 AS from_revision, revision AS to_revision
      FROM fork_memory_revisions WHERE command_id=${commandId}`;
    if (!row) return null;
    return yield* restoreRevision(row, DateTime.formatIso(yield* DateTime.now));
  }, Effect.mapError(storageError));

  const undo = Effect.fn("fork.memory.undo")(function* (input: ForkMemoryUndoInput) {
    const change = input.changeId ?? null;
    const result = yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{
          change_id: string;
          scope: string;
          memory_id: string;
          origin: string;
          from_revision: number;
          to_revision: number;
        }>`SELECT change_id, scope, memory_id, origin, from_revision, to_revision FROM fork_memory_changes
          WHERE batch_id = ${input.batchId} AND (${change} IS NULL OR change_id = ${change}) AND undone_at IS NULL
          ORDER BY created_at DESC, rowid DESC`;
        if (rows.length === 0 && change !== null) {
          const done =
            yield* sql`SELECT 1 FROM fork_memory_changes WHERE batch_id = ${input.batchId} AND change_id = ${change}`;
          if (done.length === 0) return yield* new ForkMemoryError({ reason: "not_found" });
        }
        const now = DateTime.formatIso(yield* DateTime.now);
        let undone = 0;
        let skipped = 0;
        for (const row of rows) {
          if ((yield* restoreRevision(row, now)) === null) {
            skipped += 1;
            continue;
          }
          yield* sql`UPDATE fork_memory_changes SET undone_at = ${now} WHERE change_id = ${row.change_id}`;
          undone += 1;
        }
        return { undone, skipped };
      }),
    );
    yield* Effect.annotateCurrentSpan({
      "fork.memory.undone_count": result.undone,
      "fork.memory.skipped_count": result.skipped,
    });
    return result;
  }, Effect.mapError(storageError));

  const matchesRevision = Effect.fn("ForkMemoryService.matchesRevision")(function* (
    key: ForkMemoryKey,
    expected: number,
  ) {
    const [current] = yield* sql<{ revision: number; forgotten: number }>`
      SELECT revision, payload_json IS NULL AS forgotten FROM fork_memories
      WHERE scope = ${scopeOf(key.projectId)} AND memory_id = ${key.id}`;
    return current ? !current.forgotten && current.revision === expected : expected === 0;
  }, Effect.mapError(storageError));

  const dreamMemories = Effect.fn("ForkMemoryService.dreamMemories")(function* (
    projectId: ProjectId,
    sources: ReadonlyArray<{ readonly text: string }>,
    maintenance = false,
  ) {
    yield* checkProject(projectId);
    const scope = scopeOf(projectId);
    // Compare each excerpt’s best hits before taking second-place hits from the same excerpt.
    const queries = new Set(
      sources.map(({ text }) => {
        const terms = new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu));
        return [...terms].map((term) => `"${term}"`).join(" OR ");
      }),
    );
    const candidates = new Map<string, { position: number; score: number }>();
    for (const query of queries) {
      if (!query) continue;
      const hits = yield* sql<{ id: string; score: number }>`
        SELECT s.memory_id AS id, rank AS score FROM fork_memory_search s
        JOIN fork_memories m ON m.scope = s.scope AND m.memory_id = s.memory_id
        WHERE fork_memory_search MATCH ${query} AND s.scope = ${scope}
          AND json_extract(m.payload_json, '$.archived') IS NOT 1
        ORDER BY rank, s.memory_id LIMIT 20`;
      for (const [position, { id, score }] of hits.entries()) {
        const prior = candidates.get(id);
        if (
          !prior ||
          position < prior.position ||
          (position === prior.position && score < prior.score)
        ) {
          candidates.set(id, { position, score });
        }
      }
    }
    const ids = [...candidates]
      .sort(([, a], [, b]) => a.position - b.position || a.score - b.score)
      .map(([id]) => id);
    const rankedIds = yield* encodeMemoryIds(ids.slice(0, 20));
    const entries = yield* sql<
      Pick<ForkMemory, "id" | "kind" | "revision" | "title" | "body"> & { flagged: number }
    >`
      SELECT memory_id AS id, revision, check_failed AS flagged, json_extract(payload_json, '$.kind') AS kind,
        json_extract(payload_json, '$.title') AS title, json_extract(payload_json, '$.body') AS body
      FROM fork_memories LEFT JOIN json_each(${rankedIds}) AS hits ON hits.value = memory_id
      WHERE scope = ${scope} AND payload_json IS NOT NULL AND json_extract(payload_json, '$.archived') IS NOT 1
      ORDER BY hits.key IS NULL, hits.key, json_extract(payload_json, '$.updatedAt') DESC, memory_id LIMIT 20`;
    const upkeep = maintenance
      ? yield* sql<(typeof entries)[number]>`
          SELECT memory_id AS id, revision, check_failed AS flagged,
            json_extract(payload_json, '$.kind') AS kind,
            json_extract(payload_json, '$.title') AS title,
            json_extract(payload_json, '$.body') AS body
          FROM fork_memories
          WHERE scope = ${scope} AND payload_json IS NOT NULL
            AND json_extract(payload_json, '$.archived') IS NOT 1
          ORDER BY CASE WHEN dream_offered_revision = revision THEN dream_offered_at END,
            dream_reviewed_revision IS revision, check_failed DESC,
            CASE WHEN dream_reviewed_revision = revision THEN dream_reviewed_at END,
            MAX(COALESCE(last_used_at, ''), json_extract(payload_json, '$.updatedAt')), memory_id
          LIMIT 8`
      : [];
    const picked = new Set<string>();
    const fit = (rows: typeof entries, budget: number) =>
      rows.flatMap(({ id, kind, revision, title, body, flagged }) => {
        if (picked.has(id) || body.length + title.length > budget) return [];
        picked.add(id);
        budget -= body.length + title.length;
        return [
          { id, kind, revision, title, body, ...(flagged ? { flagged: true as const } : {}) },
        ];
      });
    return [...fit(upkeep, 8_500), ...fit(entries, maintenance ? 8_500 : 16_000)];
  }, Effect.mapError(storageError));

  return ForkMemoryService.of({
    get,
    search,
    index,
    history,
    save,
    undoReviewed,
    saveReviewed: Effect.fn("ForkMemoryService.saveReviewed")((input, snapshotSources) =>
      save(input, { snapshotSources }),
    ),
    touch,
    changes,
    undo,
    matchesRevision,
    dreamMemories,
    forget,
    brief,
  });
});

export const layer = Layer.effect(ForkMemoryService, make);
