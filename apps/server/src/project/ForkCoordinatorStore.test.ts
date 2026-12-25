import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import * as Store from "./ForkCoordinatorStore.ts";

it.effect("keeps one coordinator per scope until its thread or host project is deleted", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const store = yield* Store.ForkCoordinatorStore;
    const sql = yield* SqlClient.SqlClient;
    const input = {
      projectId: ProjectId.make("project-a"),
      global: false,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      runtimeMode: "full-access" as const,
    };
    const [first, retry] = yield* Effect.all([store.claim(input), store.claim(input)], {
      concurrency: "unbounded",
    });
    assert.deepStrictEqual(first, retry);
    assert.deepStrictEqual(yield* store.forThread(first.threadId), {
      scope: first.scope,
      projectId: first.projectId,
      threadId: first.threadId,
      task: false,
    });
    const recovered = yield* store.claim({
      ...input,
      modelSelection: { ...input.modelSelection, model: "replacement" },
    });
    assert.strictEqual(recovered.threadId, first.threadId);
    assert.strictEqual(recovered.modelSelection.model, "replacement");
    const other = yield* store.claim({ ...input, projectId: ProjectId.make("project-b") });
    assert.notEqual(first.threadId, other.threadId);
    const global = yield* store.claim({ ...input, global: true });
    assert.deepStrictEqual(
      yield* store.claim({ ...input, projectId: other.projectId, global: true }),
      global,
    );
    yield* sql`
    INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, deleted_at, payload_json)
    VALUES (${first.threadId}, ${input.projectId}, 'Coordinator', 'codex', 'full-access', 'default', '2026-11-17', '2026-11-17', '2026-11-17', '{}')
  `;
    const replacement = yield* store.claim(input);
    assert.strictEqual(replacement.generation, 2);
    assert.notEqual(replacement.threadId, first.threadId);
    assert.strictEqual(yield* store.forThread(first.threadId), null);
    assert.deepStrictEqual(yield* store.claim(input), replacement);
    yield* sql`
        INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
        VALUES (${input.projectId}, 'Retired', '/retired', '[]', '2026-11-17', '2026-11-17', '2026-11-17')
      `;
    const nextHost = { ...input, global: true, projectId: other.projectId };
    assert.isNull(yield* store.get(nextHost));
    const newMain = yield* store.claim(nextHost);
    assert.notEqual(newMain.threadId, global.threadId);
    assert.equal(newMain.projectId, other.projectId);
  }).pipe(
    Effect.provide(
      Store.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
    ),
  ),
);

it.effect("finds only untouched default coordinator titles in an older workspace", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const store = yield* Store.ForkCoordinatorStore;
    const sql = yield* SqlClient.SqlClient;
    const oldTitle = "T3 fork · Project coordinator";
    const rows = [
      { id: "main", scope: "global", title: "T3 fork · Main coordinator" },
      { id: "project", scope: "project:a", title: oldTitle },
      { id: "custom", scope: "project:b", title: "T3 fork planning", titleRenamed: true },
      { id: "renamed", scope: "project:c", title: oldTitle, titleRenamed: true },
      { id: "worker", scope: null, title: oldTitle },
    ];
    for (const { id, scope, title, titleRenamed } of rows) {
      if (scope !== null) {
        yield* sql`INSERT INTO fork_coordinators VALUES (${scope}, ${id}, 1, ${id}, '{}', 'full-access')`;
      }
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (${id}, ${id}, ${title}, 'codex', 'full-access', 'default',
          '2026-11-17', '2026-11-17', ${JSON.stringify({ title, titleRenamed })})
      `;
    }
    assert.deepStrictEqual(
      (yield* store.listLegacyDefaultTitles).map((row) => row.threadId).sort(),
      ["main", "project"],
    );
  }).pipe(
    Effect.provide(
      Store.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
    ),
  ),
);
