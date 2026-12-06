import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MAIN_COORDINATOR_MEMORY_SCOPE,
  MessageId,
  ProjectId,
  ThreadId,
  RunId,
  type ForkMemorySaveInput,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import ForkMemoryTables from "../persistence/ForkMigrations/001_ForkMemory.ts";
import ForkCoordinators from "../persistence/ForkMigrations/002_ForkCoordinators.ts";
import ProjectHandoffReturns from "../persistence/ForkMigrations/003_ProjectHandoffReturns.ts";
import DreamReviews from "../persistence/ForkMigrations/004_DreamReviews.ts";
import AutomaticDreams from "../persistence/ForkMigrations/005_AutomaticDreams.ts";
import DropProjectHandoffReturns from "../persistence/ForkMigrations/006_DropProjectHandoffReturns.ts";
import AgenticMemory from "../persistence/ForkMigrations/007_AgenticMemory.ts";
import { migrationManifest, runMigrations } from "../persistence/Migrations.ts";
import * as ForkMemoryService from "./ForkMemoryService.ts";
import { MEMORY_BRIEF_MAX_BYTES } from "./forkMemoryBrief.ts";

const projectId = ProjectId.make("project-memory");
const otherProjectId = ProjectId.make("project-other");
const threadId = ThreadId.make("thread-memory");
const messageId = MessageId.make("message-memory");
const input: ForkMemorySaveInput = {
  projectId,
  id: "retry-rule",
  commandId: CommandId.make("remember-retry"),
  expectedRevision: 0,
  kind: "decision",
  title: "Retry only idempotent requests",
  body: "A failed payment request must not be retried without its idempotency key.",
  reason: "Preserve the decision behind payment recovery.",
  sources: [{ threadId, messageId }],
};

const setup = Effect.gen(function* () {
  yield* runMigrations();
  const sql = yield* SqlClient.SqlClient;
  for (const id of [projectId, otherProjectId]) {
    yield* sql`
      INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${id}, 'Test', ${`/workspace/${id}`}, '[]', '2026-11-17', '2026-11-17')
    `;
  }
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json
    ) VALUES (${threadId}, ${projectId}, 'Payments', 'codex', 'full-access', 'default', '2026-11-17', '2026-11-17', '{}')
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (${messageId}, ${threadId}, 'user', 0, '2026-11-17', '2026-11-17', ${JSON.stringify({ text: "Keep the payment idempotency key on retries." })})
  `;
  return yield* ForkMemoryService.ForkMemoryService;
});

const memoryLayer = ForkMemoryService.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect("keeps sourced revisions and rejects stale edits without duplicating retries", () =>
  Effect.gen(function* () {
    const memory = yield* setup;
    const saved = yield* memory.save(input);
    assert.strictEqual(saved.revision, 1);
    assert.deepStrictEqual(yield* memory.save(input), saved);
    assert.strictEqual(
      (yield* memory
        .save({ ...input, body: "A different request with the same command ID." })
        .pipe(Effect.flip)).reason,
      "invalid",
    );
    assert.strictEqual((yield* memory.history(input)).length, 1);
    const edited = yield* memory.save({
      ...input,
      commandId: CommandId.make("edit-retry"),
      expectedRevision: 1,
      body: "Retain the idempotency key across every payment retry, including reconnects.",
    });
    assert.strictEqual(edited.revision, 2);
    assert.strictEqual(
      (yield* memory.save({ ...input, commandId: CommandId.make("stale-dream") }).pipe(Effect.flip))
        .reason,
      "conflict",
    );
    assert.deepStrictEqual(yield* memory.get(input), edited);
    assert.deepStrictEqual(
      (yield* memory.history(input)).map((entry) => entry.revision),
      [2, 1],
    );
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = ${messageId}`;
    const corrected = yield* memory.save({
      ...input,
      commandId: CommandId.make("after-source-deletion"),
      expectedRevision: 2,
      body: "Corrected durable lesson.",
    });
    assert.strictEqual(corrected.revision, 3);
    assert.strictEqual(corrected.sources[0]?.text, "Keep the payment idempotency key on retries.");
  }).pipe(Effect.provide(memoryLayer)),
);

it.effect("scopes retrieval and rejects sources belonging to a different project", () =>
  Effect.gen(function* () {
    const memory = yield* setup;
    yield* memory.save(input);
    assert.strictEqual((yield* memory.search({ projectId, query: "idempotency" })).length, 1);
    assert.deepStrictEqual(
      yield* memory.search({ projectId: otherProjectId, query: "idempotency" }),
      [],
    );
    assert.deepStrictEqual(yield* memory.search({ projectId: null, query: "idempotency" }), []);
    assert.strictEqual(
      (yield* memory
        .save({ ...input, projectId: otherProjectId, commandId: CommandId.make("wrong-source") })
        .pipe(Effect.flip)).reason,
      "source_unavailable",
    );
    assert.deepStrictEqual(yield* memory.history({ ...input, projectId: otherProjectId }), []);
    yield* memory.save({
      ...input,
      projectId: null,
      commandId: CommandId.make("personal"),
      sources: [],
    });
    assert.strictEqual((yield* memory.search({ projectId: null, query: "idempotency" })).length, 1);
    assert.deepStrictEqual(yield* memory.search({ projectId, query: '" OR * ()' }), []);
    assert.strictEqual(
      (yield* memory.search({ projectId: ProjectId.make("absent"), query: "" }).pipe(Effect.flip))
        .reason,
      "not_found",
    );
  }).pipe(Effect.provide(memoryLayer)),
);

it.effect("lists and searches every live scope, personal first, keeping same titles apart", () =>
  Effect.gen(function* () {
    const memory = yield* setup;
    const sql = yield* SqlClient.SqlClient;
    const save = (scope: ProjectId | null, id: string, title: string) =>
      memory.save({
        ...input,
        projectId: scope,
        id,
        title,
        commandId: CommandId.make(`index-${scope ?? "personal"}-${id}`),
        sources: [],
      });
    yield* save(projectId, "hands", "How hands-on to be");
    yield* save(null, "hands", "How hands-on to be");
    yield* save(otherProjectId, "deleted", "Hands in a deleted project");
    yield* save(null, "forgotten", "Hands someone forgot");
    yield* memory.forget({ projectId: null, id: "forgotten", expectedRevision: 1 });
    yield* sql`UPDATE projection_projects SET deleted_at = '2026-11-18' WHERE project_id = ${otherProjectId}`;

    const keys = (entries: ReadonlyArray<{ projectId: ProjectId | null; id: string }>) =>
      entries.map((entry) => `${entry.projectId ?? "personal"}/${entry.id}`);
    const live = ["personal/hands", `${projectId}/hands`];
    assert.deepStrictEqual(keys(yield* memory.index({ query: "" })), live);
    assert.deepStrictEqual(keys(yield* memory.index({ query: "han" })), live);
    assert.deepStrictEqual(yield* memory.index({ query: "payments refunds" }), []);
  }).pipe(Effect.provide(memoryLayer)),
);

it.effect("forgets content and history and prevents an old capture from restoring it", () =>
  Effect.gen(function* () {
    const memory = yield* setup;
    yield* memory.save(input);
    assert.strictEqual(
      (yield* memory.forget({ ...input, expectedRevision: 2 }).pipe(Effect.flip)).reason,
      "conflict",
    );
    yield* memory.forget({ ...input, expectedRevision: 1 });
    yield* memory.forget({ ...input, expectedRevision: 1 });
    assert.strictEqual(yield* memory.get(input), null);
    assert.deepStrictEqual(yield* memory.search({ projectId, query: "idempotency" }), []);
    assert.deepStrictEqual(yield* memory.history(input), []);
    assert.strictEqual((yield* memory.save(input).pipe(Effect.flip)).reason, "forgotten");
    const sql = yield* SqlClient.SqlClient;
    assert.deepStrictEqual(yield* sql`SELECT payload_json FROM fork_memories`, [
      { payload_json: null },
    ]);
    assert.deepStrictEqual(yield* sql`SELECT * FROM fork_memory_revisions`, []);
    assert.deepStrictEqual(yield* sql`SELECT * FROM fork_memory_search`, []);
  }).pipe(Effect.provide(memoryLayer)),
);

it.effect("reopens saved memory with its source and revision after closing the database", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-memory-" });
    const layer = ForkMemoryService.layer.pipe(
      Layer.provideMerge(NodeSqliteClient.layer({ filename: `${dir}/state.sqlite` })),
      Layer.provideMerge(NodeServices.layer),
    );
    const decision = "Keep the ad hoc payment experiments offline.";
    const saved = yield* Effect.scoped(
      Effect.gen(function* () {
        const memory = yield* setup;
        yield* memory.save({
          ...input,
          projectId: MAIN_COORDINATOR_MEMORY_SCOPE,
          title: "Ad hoc payment experiments",
          commandId: CommandId.make("main-memory-reopen"),

          body: decision,
          sources: [],
        });
        return yield* memory.save(input);
      }).pipe(Effect.provide(layer)),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const memory = yield* ForkMemoryService.ForkMemoryService;
        assert.deepStrictEqual(yield* memory.get(input), saved);
        assert.strictEqual(yield* memory.get({ ...input, projectId: null }), null);
        const main = yield* memory.brief({
          projectId,
          runId: RunId.make("main-after-reopen"),
          query: "payment",
          coordinatorScope: "global",
        });
        assert.include(main, decision);
        assert.notInclude(main, "idempotency key");
        const project = yield* memory.brief({
          projectId,
          runId: RunId.make("project-after-reopen"),
          query: "payment",
        });
        assert.include(project, "idempotency key");
        assert.notInclude(project, decision);
      }).pipe(Effect.provide(layer)),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "finds standing decisions on vague coordinator turns and browses decisions past the prompt budget",
  () =>
    Effect.gen(function* () {
      const memory = yield* setup;
      const request = {
        projectId,
        runId: RunId.make("coordinator-release"),
        query: "ship it",
        coordinatorScope: "project" as const,
      };
      const release = yield* memory.save({
        ...input,
        id: "rollout",
        commandId: CommandId.make("rule"),
        title: "Production rollout policy",
        body: "Publish to the cobalt ring and wait for the operator receipt.",
      });
      const first = yield* memory.brief(request);
      assert.include(first, release.body);
      // Every run, even a worker's follow-up, sees the one-line decision index.
      assert.include(
        yield* memory.brief({ projectId, runId: RunId.make("worker"), query: request.query }),
        '["rollout","Production rollout policy"',
      );
      const revised = yield* memory.save({
        ...release,
        expectedRevision: 1,
        commandId: CommandId.make("revise"),
        body: "Publish to the amber ring first.",
      });
      assert.strictEqual(yield* memory.brief(request), first);
      const freshThread = yield* memory.brief({
        projectId,
        runId: RunId.make("new-release-thread"),
        query: request.query,
        firstTurn: true,
      });
      assert.include(freshThread, revised.body);
      assert.notInclude(freshThread, release.body);
      for (let i = 0; i < 105; i++) {
        const id = `column-${String(i).padStart(3, "0")}`;
        yield* memory.save({
          ...input,
          id,
          commandId: CommandId.make(id),
          title: `Column ${i} — ${"見積書".repeat(22)}`,
        });
      }
      const crowded = yield* memory.brief({ ...request, runId: RunId.make("crowded") });
      assert.isAtMost(Buffer.byteLength(crowded), MEMORY_BRIEF_MAX_BYTES);
      assert.notInclude(crowded, "column-104");
      const page = yield* memory.search({ projectId, query: "", afterDecisionId: "" });
      const tail = () => memory.search({ projectId, query: "", afterDecisionId: page.at(-1)!.id });
      assert.strictEqual(new Set([...page, ...(yield* tail())].map((note) => note.id)).size, 106);
      assert.include(
        (yield* tail()).map((note) => note.id),
        release.id,
      );
      assert.strictEqual((yield* memory.get({ projectId, id: release.id }))?.body, revised.body);
      assert.deepStrictEqual(
        yield* memory.search({ projectId: otherProjectId, query: "", afterDecisionId: "" }),
        [],
      );
      yield* memory.save({
        ...revised,
        expectedRevision: 2,
        commandId: CommandId.make("archive"),
        archived: true,
      });
      assert.notInclude(
        (yield* tail()).map((note) => note.id),
        release.id,
      );
      assert.strictEqual(yield* memory.brief(request), "");
    }).pipe(Effect.provide(memoryLayer)),
);

it.effect("bounds memory context and keeps retry selection stable while honoring forgetting", () =>
  Effect.gen(function* () {
    const memory = yield* setup;
    const spans: Array<Tracer.Span> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    yield* memory.save(input).pipe(Effect.withTracer(tracer));
    const request = { projectId, runId: RunId.make("memory-run"), query: "payment retries" };
    const first = yield* memory.brief(request).pipe(Effect.withTracer(tracer));
    assert.include(first, "idempotency key");
    yield* memory.save({
      ...input,
      expectedRevision: 1,
      commandId: CommandId.make("new-guidance"),
      body: "The decision has changed.",
    });
    assert.strictEqual(yield* memory.brief(request), first);
    assert.strictEqual(yield* memory.brief({ ...request, coordinatorScope: "project" }), first);
    assert.strictEqual(
      (yield* memory.brief({ ...request, projectId: otherProjectId }).pipe(Effect.flip)).reason,
      "invalid",
    );
    assert.strictEqual(
      yield* memory.brief({
        ...request,
        projectId: otherProjectId,
        runId: RunId.make("other-run"),
      }),
      "",
    );
    for (let index = 0; index < 8; index++) {
      yield* memory.save({
        ...input,
        id: `large-${index}`,
        commandId: CommandId.make(`large-${index}`),
        body: "payment 決定".repeat(400),
      });
    }
    const bounded = yield* memory.brief({ ...request, runId: RunId.make("large-run") });
    assert.isAbove(Buffer.byteLength(bounded, "utf8"), 0);
    assert.isAtMost(Buffer.byteLength(bounded, "utf8"), MEMORY_BRIEF_MAX_BYTES);
    yield* memory.forget({ ...input, expectedRevision: 2 });
    assert.strictEqual(yield* memory.brief(request).pipe(Effect.withTracer(tracer)), "");
    const briefs = spans.filter((span) => span.name === "fork.memory.brief");
    assert.deepStrictEqual(
      briefs.map((span) => span.attributes.get("fork.memory.selected_count")),
      [1, 0],
    );
    const saved = spans.find((span) => span.name === "fork.memory.save")!;
    const version = saved.attributes.get("fork.memory.version_ref");
    assert.isString(version);
    assert.deepStrictEqual(
      briefs.map((span) => span.attributes.get("fork.memory.selected_version_refs")),
      [[version], []],
    );
    const attributes = JSON.stringify(briefs.map((span) => Object.fromEntries(span.attributes)));
    for (const privateValue of [request.query, request.runId, input.id, input.title, input.body]) {
      assert.notInclude(attributes, privateValue);
    }
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json) VALUES (${request.runId}, ${threadId}, 1, 'codex', 'completed', '2026-11-17', '{}')`;
    yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${request.runId}`;
    assert.deepStrictEqual(
      yield* sql`SELECT run_id FROM fork_memory_briefs WHERE run_id = ${request.runId}`,
      [],
    );
  }).pipe(Effect.provide(memoryLayer)),
);

it.effect("flags a note whose cited code changed and leaves it out of the brief", () =>
  Effect.gen(function* () {
    const memory = yield* setup;
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // The project is a folder inside the repository, as in a monorepo.
    const repo = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-cite-" });
    const root = `${repo}/app`;
    yield* fs.makeDirectory(root);
    const git = (...args: Array<string>) =>
      spawner.string(
        ChildProcess.make("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
          cwd: repo,
        }),
      );
    yield* fs.writeFileString(
      `${root}/retry.ts`,
      "export const MAX_RETRIES = 3;\nexport const KEY = 'idempotency';\n",
    );
    yield* git("init", "-q");
    yield* git("add", "app/retry.ts");
    yield* git("commit", "-qm", "retry");
    const commit = (yield* git("rev-parse", "HEAD")).trim();
    yield* sql`UPDATE projection_projects SET workspace_root = ${root} WHERE project_id = ${projectId}`;
    // The excerpt comes from the cited commit, even though line 1 has since moved in the checkout.
    yield* fs.writeFileString(
      `${root}/retry.ts`,
      "// retries\nexport const MAX_RETRIES = 3;\nexport const KEY = 'idempotency';\n",
    );
    const saved = yield* memory.save({
      ...input,
      kind: "fact",
      citations: [{ path: "retry.ts", startLine: 1, endLine: 1, commit }],
    });
    assert.strictEqual(saved.citations?.[0]?.text, "export const MAX_RETRIES = 3;");
    const unknownCommit = yield* memory
      .save({
        ...input,
        id: "unknown-commit",
        commandId: CommandId.make("unknown-commit"),
        citations: [{ path: "retry.ts", startLine: 1, endLine: 1, commit: "0000000" }],
      })
      .pipe(Effect.flip);
    assert.strictEqual(unknownCommit.reason, "source_unavailable");
    const brief = (runId: string) =>
      memory.brief({ projectId, runId: RunId.make(runId), query: "idempotency", firstTurn: true });
    assert.include(yield* brief("before-change"), input.body);
    // A worktree on another branch leaves the note out of its own brief without flagging it for everyone.
    const worktree = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-worktree-" });
    yield* fs.writeFileString(`${worktree}/retry.ts`, "export const MAX_RETRIES = 9;\n");
    assert.notInclude(
      yield* memory.brief({
        projectId,
        runId: RunId.make("in-worktree"),
        query: "idempotency",
        firstTurn: true,
        checkoutRoot: worktree,
      }),
      input.body,
    );
    assert.isUndefined((yield* memory.get(input))?.flagged);
    yield* fs.writeFileString(`${root}/retry.ts`, "export const MAX_RETRIES = 5;\n");
    assert.notInclude(yield* brief("after-change"), input.body);
    assert.isTrue((yield* memory.get(input))?.flagged);
    assert.isTrue((yield* memory.index({ query: "" }))[0]?.flagged);
    assert.strictEqual(
      (yield* memory
        .save({
          ...input,
          id: "escape",
          commandId: CommandId.make("escape"),
          citations: [{ path: "../outside.ts", startLine: 1, endLine: 1 }],
        })
        .pipe(Effect.flip)).reason,
      "invalid",
    );
    const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-outside-" });
    yield* fs.writeFileString(`${outside}/secret.txt`, "token\n");
    yield* fs.symlink(`${outside}/secret.txt`, `${root}/linked.txt`);
    assert.strictEqual(
      (yield* memory
        .save({
          ...input,
          id: "linked",
          commandId: CommandId.make("linked"),
          citations: [{ path: "linked.txt", startLine: 1, endLine: 1 }],
        })
        .pipe(Effect.flip)).reason,
      "source_unavailable",
    );
  }).pipe(Effect.scoped, Effect.provide(memoryLayer)),
);

it.effect(
  "gives every follow-up the decision index but repeats a full note only after a while",
  () =>
    Effect.gen(function* () {
      const memory = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      yield* memory.save({ ...input, kind: "lesson", title: "Payment retries" });
      yield* memory.save({
        ...input,
        id: "rollout",
        commandId: CommandId.make("rollout"),
        title: "Production rollout policy",
        body: "Publish to the cobalt ring first.",
      });
      const brief = Effect.fn(function* (ordinal: number) {
        const runId = RunId.make(`run-${ordinal}`);
        yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (${runId}, ${threadId}, ${ordinal}, 'codex', 'running', '2026-11-17', '{}')`;
        return yield* memory.brief({
          projectId,
          runId,
          query: "retry the payment idempotency",
          firstTurn: ordinal === 1,
          threadId,
        });
      });
      const first = yield* brief(1);
      assert.include(first, input.body);
      const followUp = yield* brief(2);
      assert.notInclude(followUp, input.body);
      assert.include(followUp, '["rollout","Production rollout policy"');
      for (let ordinal = 3; ordinal <= 6; ordinal++)
        assert.notInclude(yield* brief(ordinal), input.body);
      // Five runs later the note has likely left the agent's context, so it comes back.
      assert.include(yield* brief(7), input.body);
    }).pipe(Effect.provide(memoryLayer)),
);

it.effect("undoes an automatic write and archives notes nobody used for 90 days", () =>
  Effect.gen(function* () {
    const memory = yield* setup;
    const original = yield* memory.save({ ...input, kind: "lesson" });
    const automatic = {
      automatic: { origin: "capture" as const, batchId: "capture:run-1", threadId },
    };
    const added = yield* memory.save(
      { ...input, id: "new-note", commandId: CommandId.make("auto-add"), kind: "lesson" },
      automatic,
    );
    const updated = yield* memory.save(
      {
        ...input,
        commandId: CommandId.make("auto-update"),
        expectedRevision: 1,
        kind: "lesson",
        body: "An automatic rewording.",
      },
      automatic,
    );
    assert.strictEqual(updated.origin, "capture");
    assert.strictEqual(added.origin, "capture");
    const changes = yield* memory.changes({ batchId: "capture:run-1" });
    assert.deepStrictEqual(
      changes.map((change) => [change.id, change.action, change.undone]),
      [
        ["retry-rule", "update", false],
        ["new-note", "add", false],
      ],
    );
    assert.deepStrictEqual(yield* memory.undo({ batchId: "capture:run-1" }), {
      undone: 2,
      skipped: 0,
    });
    const restored = yield* memory.get(input);
    assert.strictEqual(restored?.body, original.body);
    assert.strictEqual(restored?.revision, 3);
    assert.isUndefined(restored?.origin);
    assert.isTrue((yield* memory.get({ projectId, id: "new-note" }))?.archived);
    assert.isTrue((yield* memory.changes({ batchId: "capture:run-1" })).every((c) => c.undone));
    assert.deepStrictEqual(yield* memory.undo({ batchId: "capture:run-1" }), {
      undone: 0,
      skipped: 0,
    });

    // A note edited after the automatic write keeps the newer edit.
    const later = yield* memory.save(
      { ...input, commandId: CommandId.make("auto-2"), expectedRevision: 3, kind: "lesson" },
      { automatic: { ...automatic.automatic, batchId: "capture:run-2" } },
    );
    yield* memory.save({
      ...input,
      commandId: CommandId.make("human"),
      expectedRevision: later.revision,
      kind: "lesson",
      body: "Edited by the user.",
    });
    assert.deepStrictEqual(yield* memory.undo({ batchId: "capture:run-2" }), {
      undone: 0,
      skipped: 1,
    });

    yield* TestClock.adjust("91 days");
    assert.strictEqual(yield* memory.expire, 1);
    const expired = yield* memory.get(input);
    assert.isTrue(expired?.archived);
    assert.strictEqual(expired?.origin, "expiry");
    const [batch] = (yield* memory.changes({})).filter((change) => change.origin === "expiry");
    yield* memory.undo({ batchId: batch!.batchId });
    assert.isUndefined((yield* memory.get(input))?.archived);
  }).pipe(Effect.provide(memoryLayer)),
);

it.effect("gives notes saved before usage tracking a full 90 days after the upgrade", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({
      toMigrationInclusive: Math.max(...migrationManifest.map(([id]) => id)),
    });
    yield* ForkMemoryTables;
    yield* ForkCoordinators;
    yield* ProjectHandoffReturns;
    yield* DreamReviews;
    yield* AutomaticDreams;
    yield* DropProjectHandoffReturns;
    yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, 'Test', '/workspace/test', '[]', '2026-01-01', '2026-01-01')`;
    // A lesson as earlier builds stored it, last edited long ago but read in briefs ever since.
    const old = {
      projectId,
      id: "old-lesson",
      kind: "lesson",
      title: "Old lesson",
      body: "Learned long ago.",
      revision: 1,
      sources: [],
      reason: "Saved before usage tracking.",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    yield* sql`INSERT INTO fork_memories (scope, memory_id, revision, payload_json)
      VALUES (${`project:${projectId}`}, ${old.id}, 1, ${JSON.stringify(old)})`;
    yield* AgenticMemory;
    const [backfilled] = yield* sql<{ usedAt: string }>`
      SELECT last_used_at AS usedAt FROM fork_memories WHERE memory_id = ${old.id}`;
    // A day after the upgrade, the note's 90 days have only just started.
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(backfilled!.usedAt)));
    yield* TestClock.adjust("1 day");
    const memory = yield* ForkMemoryService.ForkMemoryService;
    assert.strictEqual(yield* memory.expire, 0);
    const kept = yield* memory.get({ projectId, id: old.id });
    assert.strictEqual(kept?.body, old.body);
    assert.isUndefined(kept?.archived);
  }).pipe(Effect.provide(memoryLayer)),
);
