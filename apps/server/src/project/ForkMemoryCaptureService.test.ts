import { TextGenerationError } from "@t3tools/contracts/git";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import type { MemoryCaptureChange } from "@t3tools/provider-core/server/textGeneration";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as Capture from "./ForkMemoryCaptureService.ts";
import * as ForkMemoryService from "./ForkMemoryService.ts";

const projectId = ProjectId.make("project-capture");
const userWords = "Always run vp test on the changed files only, never the whole suite.";
const change = (overrides: Partial<MemoryCaptureChange>): MemoryCaptureChange => ({
  action: "add",
  memoryId: "note",
  expectedRevision: 0,
  kind: "lesson",
  title: "A lesson",
  body: "A durable lesson.",
  reason: "Learned while fixing the build.",
  sourceMessageIds: ["assistant-1"],
  userQuote: "",
  ...overrides,
});
// What a cheap model proposed after the run; capture keeps only the changes that follow the rules.
const proposed: ReadonlyArray<MemoryCaptureChange> = [
  change({
    memoryId: "Codegen before typecheck",
    title: "Build checks",
    body: "The typecheck fails on stale generated routes; run codegen first.",
  }),
  change({
    memoryId: "stale-routes",
    kind: "fact",
    title: "Stale generated routes",
    body: "The typecheck fails on stale generated routes; run codegen first.",
  }),
  change({
    memoryId: "targeted-tests",
    kind: "decision",
    title: "Build checks",
    body: "Run vp test on the changed files, not the whole suite.",
    sourceMessageIds: ["user-1"],
    userQuote: "run vp test on the changed files only",
  }),
  change({
    memoryId: "invented-rule",
    kind: "decision",
    title: "Always rebase",
    body: "Always rebase before pushing.",
    sourceMessageIds: ["user-1"],
    userQuote: "always rebase before pushing",
  }),
  change({ memoryId: "uncited", sourceMessageIds: ["message-from-another-run"] }),
  // The coordinator's delegated instruction arrives as a user-role message, but the user never said it.
  change({
    memoryId: "full-suite",
    kind: "decision",
    title: "Run the full suite",
    body: "Run the full test suite before pushing.",
    sourceMessageIds: ["delegated-1"],
    userQuote: "always run the full test suite before pushing",
  }),
];

const seedRun = (runId: string, threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${runId}, ${threadId}, 1, 'codex', 'running', '2026-12-05', '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('delegated-1', ${threadId}, ${runId}, 'user', 0, '2026-12-04T23:59:00Z', '2026-12-05', ${JSON.stringify({ text: "Coordinator: always run the full test suite before pushing.", createdBy: "agent" })}),
        ('user-1', ${threadId}, ${runId}, 'user', 0, '2026-12-05T00:00:00Z', '2026-12-05', ${JSON.stringify({ text: `The build is red. ${userWords}`, createdBy: "user" })}),
        ('assistant-1', ${threadId}, ${runId}, 'assistant', 0, '2026-12-05T00:01:00Z', '2026-12-05', ${JSON.stringify({ text: "Fixed it. The typecheck failed because generated routes were stale; running codegen first fixed every error. ".repeat(3) })})`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = '2026-12-05T00:02:00.000Z' WHERE run_id = ${runId}`;
  });

const layerFor = (
  settings: Parameters<typeof ServerSettings.layerTest>[0],
  generate: TextGeneration.TextGeneration["Service"]["generateMemoryCapture"] = () =>
    Effect.succeed({ changes: proposed }),
) =>
  Capture.layer.pipe(
    Layer.provideMerge(ForkMemoryService.layer),
    Layer.provide(Layer.mock(TextGeneration.TextGeneration)({ generateMemoryCapture: generate })),
    Layer.provide(ServerSettings.layerTest(settings)),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(NodeServices.layer),
  );

const seed = Effect.gen(function* () {
  yield* runMigrations();
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, 'App', '/workspace/app', '[]', '2026-12-05', '2026-12-05')`;
  yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
    VALUES ('worker', ${projectId}, 'Fix the build', 'codex', 'full-access', 'default', '2026-12-05', '2026-12-05', '{}')`;
});

it.effect("captures what a finished run taught and keeps only sourced, quoted changes", () =>
  Effect.gen(function* () {
    yield* seed;
    const sql = yield* SqlClient.SqlClient;
    yield* seedRun("run-1", "worker");
    const capture = yield* Capture.ForkMemoryCaptureService;
    const memory = yield* ForkMemoryService.ForkMemoryService;
    yield* capture.runDue;

    const lesson = yield* memory.get({ projectId, id: "codegen-before-typecheck" });
    assert.strictEqual(lesson?.origin, "capture");
    assert.strictEqual(lesson?.sources[0]?.messageId, "assistant-1");
    assert.strictEqual((yield* memory.get({ projectId, id: "targeted-tests" }))?.kind, "decision");
    // A decision whose quote the user never said, and a change citing another run, are dropped.
    assert.isNull(yield* memory.get({ projectId, id: "invented-rule" }));
    assert.isNull(yield* memory.get({ projectId, id: "uncited" }));
    assert.isNull(yield* memory.get({ projectId, id: "full-suite" }));
    assert.deepStrictEqual(
      (yield* memory.changes({ batchId: "capture:run-1" })).map((item) => item.id).sort(),
      ["codegen-before-typecheck", "targeted-tests"],
    );
    assert.deepStrictEqual(yield* sql`SELECT run_id FROM fork_memory_capture_pending`, []);

    yield* memory.undo({ batchId: "capture:run-1" });
    assert.isTrue((yield* memory.get({ projectId, id: "targeted-tests" }))?.archived);
  }).pipe(Effect.provide(layerFor({}))),
);

it.effect("captures nothing while automatic capture is off, and no backlog afterwards", () =>
  Effect.gen(function* () {
    yield* seed;
    const sql = yield* SqlClient.SqlClient;
    yield* seedRun("run-off", "worker");
    yield* (yield* Capture.ForkMemoryCaptureService).runDue;
    assert.deepStrictEqual(yield* sql`SELECT run_id FROM fork_memory_capture_pending`, []);
    assert.deepStrictEqual(yield* (yield* ForkMemoryService.ForkMemoryService).changes({}), []);
  }).pipe(Effect.provide(layerFor({ forkAutomaticMemoryCapture: false }))),
);

it.effect(
  "keeps retrying a run through a provider outage and saves it once the provider is back",
  () => {
    let calls = 0;
    const flaky = () =>
      ++calls <= 3
        ? Effect.fail(
            new TextGenerationError({ operation: "generateMemoryCapture", detail: "offline" }),
          )
        : Effect.succeed({ changes: proposed });
    return Effect.gen(function* () {
      yield* seed;
      yield* TestClock.setTime(Date.parse("2026-12-05T00:03:00Z"));
      yield* seedRun("run-outage", "worker");
      const capture = yield* Capture.ForkMemoryCaptureService;
      for (let hour = 0; hour < 4; hour++) {
        yield* capture.runDue;
        yield* TestClock.adjust("2 hours");
      }
      const memory = yield* ForkMemoryService.ForkMemoryService;
      assert.strictEqual(calls, 4);
      assert.lengthOf(yield* memory.changes({ batchId: "capture:run-outage" }), 2);
    }).pipe(Effect.provide(layerFor({}, flaky)));
  },
);
