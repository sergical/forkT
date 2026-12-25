import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ForkRoutedThreads from "./ForkRoutedThreads.ts";

const instanceId = ProviderInstanceId.make("codex");

it.effect("keeps the latest routing decision for each thread", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const store = yield* ForkRoutedThreads.ForkRoutedThreads;
    const routed = ThreadId.make("thread-routed");
    const chosen = ThreadId.make("thread-chosen");
    yield* store.record(routed, { instanceId, taskType: "quick", reason: "Quick pool" });
    yield* store.record(routed, { instanceId, taskType: "build", reason: "Build pool" });
    yield* store.record(chosen, {
      instanceId,
      taskType: null,
      reason: "The caller chose this account",
    });
    assert.deepStrictEqual(yield* store.get(routed), {
      instanceId,
      taskType: "build",
      reason: "Build pool",
    });
    assert.deepStrictEqual(yield* store.get(chosen), {
      instanceId,
      taskType: null,
      reason: "The caller chose this account",
    });
    assert.strictEqual(yield* store.get(ThreadId.make("thread-unrecorded")), undefined);
  }).pipe(
    Effect.provide(
      ForkRoutedThreads.layer.pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  ),
);

it.effect("fails instead of reporting no record when the table cannot be used", () =>
  Effect.gen(function* () {
    const store = yield* ForkRoutedThreads.ForkRoutedThreads;
    const thread = ThreadId.make("thread-routed");
    const saved = yield* Effect.flip(
      store.record(thread, { instanceId, taskType: "build", reason: "Build" }),
    );
    const read = yield* Effect.flip(store.get(thread));
    assert.strictEqual(saved._tag, "ForkRoutedThreadsError");
    assert.strictEqual(read._tag, "ForkRoutedThreadsError");
  }).pipe(
    Effect.provide(
      ForkRoutedThreads.layer.pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  ),
);
