import { type ServerProvider } from "@t3tools/contracts/server";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { MAIN_COORDINATOR_MEMORY_SCOPE } from "@t3tools/contracts/forkMemory";
import {
  CommandId,
  RunId,
  ProjectId,
  ThreadId,
  MessageId,
  EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import { AuthOrchestrationReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as RpcTest from "effect/rpc/RpcTest";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as Invocation from "../mcp/McpInvocationContext.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as MemoryHandlers from "../mcp/toolkits/memory/handlers.ts";
import { MemoryToolkit } from "../mcp/toolkits/memory/tools.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import { runForkMigrations } from "../persistence/ForkMigrations.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Coordinator from "./ForkCoordinatorService.ts";
import * as Store from "./ForkCoordinatorStore.ts";
import * as Memory from "./ForkMemoryService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Dream from "./ForkDreamService.ts";

const projectId = ProjectId.make("dream-project");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test" };
// Rewinding the migration records to an older Dream schema reruns migration 16 too.
const undoProjectHandoffTitle = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP INDEX fork_project_thread_return_source_pending`;
  yield* sql`DROP INDEX fork_project_thread_return_request`;
  yield* sql`ALTER TABLE fork_project_thread_returns DROP COLUMN title`;
  yield* sql`ALTER TABLE fork_project_thread_returns DROP COLUMN source_message_id`;
});
const seed = Effect.gen(function* () {
  yield* runMigrations();
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES (${projectId}, 'Dream', '/workspace/dream', '[]', '1970-01-01', '1970-01-01')`;
  yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json) VALUES ('worker-source', ${projectId}, 'Worker', 'codex', 'full-access', 'default', '1970-01-01', '1970-01-01', '{}')`;
  yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json) VALUES ('source-run', 'worker-source', 1, 'codex', 'completed', '1970-01-01', '{}')`;
  yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json) VALUES ('source-message', 'worker-source', 'source-run', 'assistant', 0, '1970-01-01', '1970-01-01', ${JSON.stringify({ text: "Retain the retry key across reconnects. The watchdog fallback has been removed." })})`;
});
const database = (filename: string) =>
  Layer.merge(Store.layer, Memory.layer).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename })),
    Layer.provideMerge(NodeServices.layer),
  );
const testServices = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* Store.ForkCoordinatorStore;
  const claimed = yield* store.claim({
    projectId,
    global: false,
    modelSelection,
    runtimeMode: "full-access",
  });
  const requests: Array<Launch.ThreadLaunchInput> = [];
  const corrections: Array<ThreadManagement.ThreadManagementSendInput> = [];
  let fail = false;
  const selectedModel = { instanceId: ProviderInstanceId.make("devReplay"), model: "question" };
  let currentModel = selectedModel;
  const services = Layer.mergeAll(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed({
          ...liveThreadShell(
            threadId,
            threadId.startsWith("fork:dream:")
              ? {
                  interactionMode: "plan",
                  runtimeMode: "approval-required",
                  activeRunId: RunId.make(threadId.slice("fork:dream:".length)),
                }
              : {},
          ),
          modelSelection: currentModel,
        }),
      sendToThread: (input) =>
        Effect.gen(function* () {
          corrections.push(input);
          yield* sql`INSERT OR IGNORE INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
            SELECT ${input.commandId}, ${input.threadId}, MAX(ordinal) + 1, 'codex', ${input.modelSelection?.instanceId ?? null}, 'running', '1970-01-01', '{}'
            FROM orchestration_v2_projection_runs WHERE thread_id = ${input.threadId}`;
          yield* sql`INSERT OR IGNORE INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json) VALUES (${input.messageId}, ${input.threadId}, ${input.commandId}, 'user', 0, '1970-01-01', '1970-01-01', ${JSON.stringify({ text: input.text })})`;
          return {} as never;
        }).pipe(Effect.orDie),
    }),
    Layer.succeed(Store.ForkCoordinatorStore, store),
    Layer.succeed(SqlClient.SqlClient, sql),
    Layer.succeed(Memory.ForkMemoryService, yield* Memory.ForkMemoryService),
    Layer.mock(Coordinator.ForkCoordinatorService)({
      open: () => Effect.succeed({ projectId, global: false, threadId: claimed.threadId }),
    }),
    Layer.mock(Launch.ThreadLaunchService)({
      launch: (input) =>
        Effect.gen(function* () {
          requests.push(input);
          if (fail)
            return yield* new Launch.ThreadLaunchError({
              commandId: input.commandId,
              projectId,
              operation: "create-thread",
              cause: "simulated lost launch",
            });
          const threadId = input.threadId ?? ThreadId.make("missing");
          yield* sql`INSERT OR IGNORE INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json) VALUES (${threadId}, ${projectId}, 'Dream', 'codex', 'approval-required', 'plan', '1970-01-01', '1970-01-01', '{}')`.pipe(
            Effect.orDie,
          );
          yield* sql`INSERT OR IGNORE INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json) VALUES (${input.commandId}, ${threadId}, 1, 'codex', ${input.modelSelection.instanceId}, 'running', '1970-01-01', '{}')`.pipe(
            Effect.orDie,
          );
          return {
            threadId,
            projection: idleThreadProjection(liveThreadShell(threadId)),
            resumed: false,
          };
        }),
    }),
  );

  return {
    services: Dream.layer.pipe(Layer.provideMerge(services)),
    claimed,
    requests,
    corrections,
    selectedModel,
    failLaunch: () => {
      fail = true;
    },
    finishRecovery: () => {
      fail = false;
      currentModel = { ...selectedModel, model: "plan-and-reads" };
    },
  };
});
const reply = (runId: string, answer: unknown, completedAt = "1970-01-01T00:30:00.000Z") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [run] = yield* sql<{
      thread_id: string;
    }>`SELECT thread_id FROM orchestration_v2_projection_runs WHERE run_id = ${runId}`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ${completedAt} WHERE run_id = ${runId}`;
    if (answer !== null) {
      const text = typeof answer === "string" ? answer : JSON.stringify(answer);
      yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json) VALUES (${`reply:${runId}`}, ${run!.thread_id}, ${runId}, 'assistant', 0, '1970-01-01', '1970-01-01', ${JSON.stringify({ text })})`;
    }
    yield* Effect.flatMap(Dream.ForkDreamService, (dreams) => dreams.collectReplies);
  });

it.effect(
  "resumes the same retained Dream snapshot after failure and reuses active or unchanged reviews",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const { services, requests, corrections, selectedModel, failLaunch, finishRecovery } =
        yield* testServices;
      failLaunch();
      yield* Effect.gen(function* () {
        const dreams = yield* Dream.ForkDreamService;
        const input = { projectId, commandId: CommandId.make("first-dream") };
        yield* dreams.start(input).pipe(Effect.flip);
        const firstRequest = requests[0];
        assert.include(firstRequest?.initialMessage?.text ?? "", "source-message");
        assert.deepStrictEqual(firstRequest?.modelSelection, selectedModel);
        assert.isNotTrue(firstRequest?.reuseExistingThread);
        assert.strictEqual(firstRequest?.runtimeMode, "approval-required");
        assert.strictEqual(firstRequest?.interactionMode, "plan");
        // The retry must use the retained evidence even after its original message was removed.
        yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'source-message'`;
        finishRecovery();
        const currentModel = { ...selectedModel, model: "plan-and-reads" };
        const resumed = yield* dreams.start({ ...input, commandId: CommandId.make("retry-dream") });
        assert.isTrue(resumed.reused);
        assert.strictEqual(resumed.sourceCount, 1);
        assert.deepStrictEqual(requests[1], { ...firstRequest, modelSelection: currentModel });
        const active = yield* dreams.start({
          ...input,
          commandId: CommandId.make("while-running"),
        });
        assert.strictEqual(active.threadId, resumed.threadId);
        yield* reply(input.commandId, { suggestions: [] });
        yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json) VALUES ('source-message', 'worker-source', 'source-run', 'assistant', 0, '1970-01-01', '1970-01-01', ${JSON.stringify({ text: "Retain the retry key across reconnects. The watchdog fallback has been removed." })})`;
        const unchanged = yield* dreams.start({
          ...input,
          commandId: CommandId.make("no-new-evidence"),
        });
        assert.isTrue(unchanged.reused);
        assert.strictEqual(unchanged.threadId, resumed.threadId);
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = ${JSON.stringify({ text: "New evidence: reconnect must retain the request body too." })} WHERE message_id = 'source-message'`;
        const next = yield* dreams.start({ ...input, commandId: CommandId.make("new-evidence") });
        assert.isFalse(next.reused);
        assert.notEqual(next.threadId, resumed.threadId);
        assert.include(requests.at(-1)?.initialMessage?.text ?? "", "request body");
        yield* reply("new-evidence", "I reviewed the notes and found nothing.");
        yield* dreams.collectReplies;
        const [correction] = corrections;
        assert.lengthOf(corrections, 1);
        assert.strictEqual(correction?.threadId, next.threadId);
        assert.deepStrictEqual(correction?.modelSelection, currentModel);
        assert.strictEqual((yield* dreams.review(next.threadId))?.state, "running");
        yield* reply(correction!.commandId, {
          suggestions: [
            {
              memoryId: "retry",
              expectedRevision: 2,
              kind: "lesson",
              title: "Retries",
              body: "Reuse the retry key.",
              reason: "Reconnects must keep the key.",
              sources: [{ threadId: "worker-source", messageId: "source-message" }],
            },
          ],
        });
        assert.lengthOf(corrections, 1);
        assert.deepInclude(yield* dreams.review(next.threadId), {
          state: "incomplete",
          failure: "invalid",
        });
        assert.deepEqual((yield* dreams.review(resumed.threadId))?.suggestions, []);
        assert.strictEqual((yield* dreams.review(resumed.threadId))?.state, "ready");
        assert.strictEqual(
          (yield* dreams.start({ ...input, commandId: CommandId.make("while-running") })).threadId,
          resumed.threadId,
        );
        assert.isFalse(
          (yield* dreams.start({ ...input, commandId: CommandId.make("retry-incomplete") })).reused,
        );
      }).pipe(Effect.provide(services));
    }).pipe(Effect.provide(database(":memory:"))),
);

it.effect(
  "uses the chosen backup when out of allowance, corrects one unusable reply and refuses other accounts",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const { services, requests, corrections } = yield* testServices;
      const primary = { instanceId: ProviderInstanceId.make("work"), model: "fast" };
      const backup = { instanceId: ProviderInstanceId.make("local"), model: "small" };
      const providers = [primary, backup].map(({ instanceId, model }): ServerProvider => ({
        instanceId,
        driver: ProviderDriverKind.make("custom"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "1970-01-01T00:00:00.000Z",
        slashCommands: [],
        skills: [],
        models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
        usageLimits: {
          checkedAt: "1970-01-01T00:00:00.000Z",
          windows: [
            {
              id: "weekly",
              label: "Weekly",
              kind: "weekly",
              usedPercent: instanceId === primary.instanceId ? 100 : 10,
            },
          ],
        },
      }));
      yield* Effect.gen(function* () {
        const dreams = yield* Dream.ForkDreamService;
        const sql = yield* SqlClient.SqlClient;
        const suggestion = {
          memoryId: "retry",
          expectedRevision: 0,
          kind: "lesson",
          title: "Retries",
          body: "Reuse the retry key.",
          reason: "Reconnects must preserve the key.",
          sources: [{ threadId: "worker-source", messageId: "source-message" }],
        };
        const { threadId } = yield* dreams.start({ projectId, commandId: CommandId.make("retry") });
        assert.deepEqual(requests.at(-1)?.modelSelection, backup);
        yield* reply("retry", {
          suggestions: [
            { ...suggestion, sources: [{ threadId: "elsewhere", messageId: "source-message" }] },
          ],
        });
        const [correction] = corrections;
        assert.strictEqual(correction?.threadId, threadId);
        assert.deepEqual(correction?.modelSelection, backup);
        assert.include(correction!.text, "messageId");
        yield* reply(
          correction!.commandId,
          `Here is the review:\n${JSON.stringify({ suggestions: [suggestion] })}`,
        );
        assert.strictEqual(
          (yield* dreams.review(threadId))?.suggestions[0]?.proposed.body,
          "Reuse the retry key.",
        );
        assert.strictEqual(
          (yield* dreams.results()).find((r) => r.threadId === threadId)?.pendingCount,
          1,
        );
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = ${JSON.stringify({ text: "Retries must keep the request body too." })} WHERE message_id = 'source-message'`;
        const other = yield* dreams.start({
          projectId,
          commandId: CommandId.make("other-account"),
        });
        yield* sql`UPDATE orchestration_v2_projection_runs SET provider_instance_id = ${primary.instanceId} WHERE run_id = 'other-account'`;
        yield* reply("other-account", { suggestions: [] });
        assert.strictEqual((yield* dreams.review(other.threadId))?.failure, "permission");
        assert.lengthOf(corrections, 1);
      }).pipe(
        Effect.provide(
          services.pipe(
            Layer.provideMerge(
              ServerSettings.layerTest({
                providerInstances: {
                  [backup.instanceId]: {
                    driver: ProviderDriverKind.make("custom"),
                    enabled: true,
                    config: {},
                  },
                },
                forkDreamModel: primary,
                forkDreamFallback: backup,
              }),
            ),
            Layer.provideMerge(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(database(":memory:"))),
);

it.effect("repeated Dreams leave one decision per proposal, including after an upgrade", () =>
  Effect.gen(function* () {
    yield* seed;
    const { services } = yield* testServices;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const dreams = yield* Dream.ForkDreamService;
      const proposal = {
        memoryId: "retry-key",
        expectedRevision: 0,
        kind: "lesson",
        title: "Reuse the retry key",
        body: "Reuse the key after reconnecting.",
        reason: "Avoid double delivery.",
        sources: [{ threadId: "worker-source", messageId: "source-message" }],
      };
      const first = yield* dreams.start({ projectId, commandId: CommandId.make("first") });
      yield* reply("first", { suggestions: [proposal] });
      yield* sql`UPDATE orchestration_v2_projection_messages SET updated_at='1970-01-02' WHERE message_id='source-message'`;
      const second = yield* dreams.start({ projectId, commandId: CommandId.make("second") });
      const repeat = {
        ...proposal,
        memoryId: "retain-key",
        body: "Keep the key when reconnecting.",
      };
      const other = {
        ...proposal,
        memoryId: "watchdog",
        title: "Remove the watchdog",
        body: "The fallback is gone.",
      };
      yield* reply("second", { suggestions: [repeat, other] });
      const pending = () =>
        dreams
          .results()
          .pipe(Effect.map((rows) => rows.reduce((n, row) => n + (row.pendingCount ?? 0), 0)));
      assert.strictEqual(yield* pending(), 2);
      assert.deepEqual(
        (yield* dreams.review(second.threadId))?.suggestions.map((s) => s.memoryId),
        ["watchdog"],
      );

      const legacy = {
        ...(yield* dreams.review(first.threadId))!.suggestions[0]!,
        memoryId: "inferred-rule",
        suggestionId: "inferred-rule",
        proposed: {
          kind: "preference",
          title: "Require approval",
          body: "Ask before reconnecting.",
        },
      };
      yield* sql`UPDATE fork_dream_reviews SET suggestions_json=json_insert(suggestions_json,
          '$[#]',json(${JSON.stringify(legacy)}),
          '$[#]',json_object('memoryId','older-format','expectedRevision',0,'status','pending'),
          '$[#]',
          json((SELECT suggestions_json -> 0 FROM fork_dream_reviews WHERE thread_id=${first.threadId})))
          WHERE thread_id=${second.threadId}`;
      yield* undoProjectHandoffTitle;
      yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id>=14`;
      yield* runMigrations();
      const [upgraded] = yield* sql<{ status: string }>`
        SELECT s.value ->> 'status' AS status FROM fork_dream_reviews d, json_each(d.suggestions_json) s
        WHERE d.thread_id=${second.threadId} AND s.value ->> 'suggestionId'='inferred-rule'`;
      assert.strictEqual(upgraded?.status, "kept");
      assert.strictEqual(yield* pending(), 3);
      yield* dreams.decide({
        threadId: first.threadId,
        suggestionId: "retry-key",
        decision: "keep",
      });
      assert.strictEqual(yield* pending(), 2);
      yield* dreams.decide({
        threadId: first.threadId,
        suggestionId: "retry-key",
        decision: "undo",
      });
      assert.strictEqual(yield* pending(), 3);
    }).pipe(Effect.provide(services));
  }).pipe(Effect.provide(database(":memory:"))),
);

const scopeFor = (threadId: ThreadId): Invocation.McpInvocationScope => ({
  environmentId: EnvironmentId.make("test-environment"),
  issuedAt: 0,
  requestNamespace: "dream-test",
  thread: { threadId, providerInstanceId: modelSelection.instanceId, providerSessionId: "session" },
  client: undefined,
  capabilities: new Set(["orchestration"]),
});

it.effect(
  "returns the plan-mode review to its callers once and preserves human decisions across restart",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "forkt-dream-" });
      const db = database(`${directory}/test.sqlite`);
      const caller = ThreadId.make("fork:global:1");
      const source = {
        threadId: ThreadId.make("worker-source"),
        messageId: MessageId.make("source-message"),
      };
      const key = { projectId, id: "retry-rule" };
      const before = {
        ...key,
        commandId: CommandId.make("before"),
        kind: "decision" as const,
        title: "Retry",
        body: "Keep the request key.",
        reason: "Project decision.",
        sources: [source],
        expectedRevision: 0,
      };
      const start = { projectId, commandId: CommandId.make("review-retained") };
      const threadId = ThreadId.make(`fork:dream:${start.commandId}`);
      const proposed = {
        memoryId: key.id,
        expectedRevision: 1,
        kind: before.kind,
        title: before.title,
        body: "Retain the retry key across reconnects.",
        reason: "Verified by the worker.",
        sources: [source],
      };
      const suggestions = [
        proposed,
        {
          ...proposed,
          memoryId: "retry-log",
          expectedRevision: 0,
          kind: "lesson",
          title: "Retry log",
          body: "Look for the original retry key in the log after reconnecting.",
        },
        { ...proposed, memoryId: "other", title: "Other rule" },
        {
          memoryId: "watchdog",
          expectedRevision: 1,
          retire: true as const,
          reason: "The fallback was removed.",
          sources: [source],
        },
      ];
      const first = Effect.gen(function* () {
        yield* seed;
        const { services, claimed, corrections } = yield* testServices;
        return yield* Effect.gen(function* () {
          const memory = yield* Memory.ForkMemoryService;
          const dreams = yield* Dream.ForkDreamService;
          const sql = yield* SqlClient.SqlClient;
          yield* memory.save(before);
          yield* memory.save({
            ...before,
            id: "other",
            title: "Other rule",
            commandId: CommandId.make("other-before"),
          });
          yield* memory.save({
            ...before,
            id: "watchdog",
            title: "Watchdog fallback",
            body: "Enable the watchdog fallback.",
            commandId: CommandId.make("watchdog-before"),
          });
          for (const id of ["retry-lesson", "retry-lesson-copy"]) {
            yield* memory.save({
              ...before,
              id,
              kind: "lesson",
              title: id === "retry-lesson" ? "Retry key" : "Retry key copy",
              body: "Retain the retry key across reconnects.",
              commandId: CommandId.make(`${id}-before`),
            });
          }
          yield* TestClock.adjust("1 day");
          for (let i = 0; i < 24; i++) {
            yield* memory.save({
              ...before,
              id: `theme-${i}`,
              title: "Dark theme",
              body: `Use muted colors for theme ${i}.`,
              sources: [],
              commandId: CommandId.make(`newer-${i}`),
            });
          }
          // A lesson whose cited file was later deleted, so its excerpt can no longer be read.
          const checkout = `${directory}/checkout`;
          yield* fs.makeDirectory(checkout);
          yield* fs.writeFileString(
            `${checkout}/deploy.ts`,
            "export const DEPLOY_DAY = 'friday';\n",
          );
          yield* fs.writeFileString(
            `${checkout}/release.ts`,
            "export const DEPLOY_DAY = 'monday';\n",
          );
          yield* sql`UPDATE projection_projects SET workspace_root = ${checkout} WHERE project_id = ${projectId}`;
          yield* memory.save({
            ...before,
            id: "deploy-day",
            kind: "lesson",
            title: "Deploy day",
            body: "Deploys go out on Fridays.",
            citations: [{ path: "deploy.ts", startLine: 1, endLine: 1 }],
            commandId: CommandId.make("deploy-day-before"),
          });
          yield* fs.remove(`${checkout}/deploy.ts`);
          yield* sql`UPDATE fork_memories SET check_failed = 1 WHERE memory_id = 'deploy-day'`;
          const server = yield* McpServer.McpServer;
          const profile = {
            protocolVersion: "2025-06-18" as const,
            capabilities: {},
            clientInfo: { name: "codex", version: "test" },
          };
          const client = McpSchema.McpServerClient.of({
            ...profile,
            clientId: 1,
            clientCapabilities: {},
            initializePayload: profile,
            getClient: Effect.die("unused"),
          });
          const call = (id: ThreadId, name: string, input: Record<string, unknown>) =>
            server
              .callTool({ name, arguments: input })
              .pipe(
                Effect.provideService(Invocation.McpInvocationContext, scopeFor(id)),
                Effect.provideService(McpSchema.McpServerClient, client),
              );
          assert.deepInclude((yield* call(caller, "t3_dream_start", start)).structuredContent, {
            threadId,
          });
          assert.strictEqual(
            (yield* dreams.start({ ...start, commandId: CommandId.make("settings-request") }))
              .threadId,
            threadId,
          );
          const snapshot = (yield* sql<{
            snapshot_json: string;
          }>`SELECT snapshot_json FROM fork_dream_reviews WHERE thread_id = ${threadId}`)[0]!;
          const candidates = JSON.parse(snapshot.snapshot_json).memories as Array<{ id: string }>;
          assert.includeMembers(
            candidates.map((entry) => entry.id),
            [key.id, "watchdog"],
          );
          assert.include(
            candidates.map((entry) => entry.id),
            "deploy-day",
          );
          yield* reply(
            start.commandId,
            {
              suggestions,
              housekeeping: [
                {
                  action: "merge",
                  memoryId: "retry-lesson",
                  expectedRevision: 1,
                  mergeIds: [{ memoryId: "retry-lesson-copy", expectedRevision: 1 }],
                  title: "Retry key",
                  body: "Retain the retry key across reconnects.",
                  reason: "The two lessons say the same thing.",
                },
              ],
            },
            "2026-11-17T01:30:00Z",
          );
          yield* dreams.collectReplies;
          const [correction] = corrections;
          assert.lengthOf(corrections, 1);
          assert.isUndefined((yield* memory.get({ projectId, id: "retry-lesson-copy" }))?.archived);
          assert.deepEqual(yield* dreams.results(caller), []);
          const completedAt = "2026-11-17T01:31:00Z";
          yield* reply(correction!.commandId, { suggestions }, completedAt);
          assert.isUndefined((yield* memory.get({ projectId, id: "deploy-day" }))?.archived);
          assert.lengthOf(yield* memory.history(key), 1);
          yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = ${source.messageId}`;
          const result = [
            {
              threadId,
              projectId,
              state: "ready" as const,
              instanceId: ProviderInstanceId.make("devReplay"),
              model: "question",
              reviewedCount: 0,
              pendingCount: 4,
              suggestionCount: 4,
              changeCount: 0,
              completedAt,
            },
          ];
          assert.deepEqual(yield* dreams.results(caller), result);
          assert.deepEqual(yield* dreams.results(claimed.threadId), result);
          assert.deepEqual(yield* dreams.results(source.threadId), []);
          const detail = yield* dreams.review(threadId);
          assert.deepEqual(detail?.suggestions[0]?.original, {
            kind: before.kind,
            title: before.title,
            body: before.body,
          });
          assert.deepEqual(detail?.suggestions[0]?.sources, [
            {
              ...source,
              text: "Retain the retry key across reconnects. The watchdog fallback has been removed.",
            },
          ]);
          yield* memory.save({
            ...before,
            id: "other",
            expectedRevision: 1,
            body: "A newer human decision.",
            commandId: CommandId.make("other-after"),
          });
          assert.strictEqual(
            (yield* dreams.decide({ threadId, suggestionId: "other", decision: "save" }))
              .suggestions[2]?.status,
            "stale",
          );
          const decision = { threadId, suggestionId: key.id, decision: "save" as const };
          const readOnlyGroup = WsRpcGroup.omit(
            ...[...WsRpcGroup.requests.keys()].filter(
              (
                tag,
              ): tag is Exclude<
                keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
                typeof WS_METHODS.forkDreamDecide
              > => tag !== WS_METHODS.forkDreamDecide,
            ),
          );
          const handler = readOnlyGroup.toLayerHandler(WS_METHODS.forkDreamDecide, dreams.decide);
          const rpc = (
            scopes: ReadonlyArray<
              typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope
            >,
          ) =>
            RpcTest.makeClient(readOnlyGroup).pipe(
              Effect.provide(Layer.merge(handler, RpcAuthorization.layer(scopes))),
            );
          const reader = yield* rpc([AuthOrchestrationReadScope]);
          assert.deepInclude(
            yield* reader[WS_METHODS.forkDreamDecide](decision).pipe(Effect.flip),
            { requiredPermission: AuthOrchestrationOperateScope },
          );
          const writer = yield* rpc([AuthOrchestrationOperateScope]);
          yield* Effect.all(
            [
              writer[WS_METHODS.forkDreamDecide](decision),
              writer[WS_METHODS.forkDreamDecide](decision),
            ],
            { concurrency: "unbounded" },
          );
          yield* dreams.decide({ threadId, suggestionId: "other", decision: "keep" });
          yield* dreams.decide({ threadId, suggestionId: "retry-log", decision: "save" });
          const query = {
            projectId,
            query: "watchdog",
            runId: RunId.make("recalled-before-retirement"),
          };
          assert.include(yield* memory.brief(query), "Enable the watchdog");
          yield* dreams.decide({ threadId, suggestionId: "watchdog", decision: "save" });
          assert.notInclude(yield* memory.brief(query), "Enable the watchdog");
          assert.deepEqual(yield* memory.search(query), []);
        }).pipe(
          Effect.provide(
            McpHttpServer.toolkitRegistration(MemoryToolkit, MemoryHandlers.layer).pipe(
              Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
              Layer.provideMerge(services),
            ),
          ),
        );
      });
      yield* Effect.scoped(first.pipe(Effect.provide(db)));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { services } = yield* testServices;
          yield* Effect.gen(function* () {
            const dreams = yield* Dream.ForkDreamService;
            const memory = yield* Memory.ForkMemoryService;
            const review = yield* dreams.decide({
              threadId,
              suggestionId: key.id,
              decision: "save",
            });
            assert.deepEqual(
              review.suggestions.map((s) => s.status),
              ["saved", "saved", "kept", "saved"],
            );
            assert.lengthOf(yield* dreams.results(caller), 1);
            const retiredKey = { projectId, id: "watchdog" };
            const archived = yield* memory.get(retiredKey);
            assert.isOk(archived);
            assert.isTrue(archived.archived);
            assert.deepEqual(
              (yield* memory.history(retiredKey)).map((r) => r.revision),
              [2, 1],
            );
            yield* memory.save({
              ...archived,
              archived: false,
              expectedRevision: archived.revision,
              commandId: CommandId.make("restore-watchdog"),
              reason: "The feature is back.",
            });
            assert.include(
              yield* memory.brief({
                projectId,
                query: "watchdog",
                runId: RunId.make("after-restore"),
              }),
              "Enable the watchdog",
            );
            assert.lengthOf(yield* memory.history(key), 2);
            assert.strictEqual((yield* memory.get(key))?.body, proposed.body);
            assert.strictEqual((yield* memory.get({ ...key, id: "retry-log" }))?.revision, 1);
            assert.strictEqual(
              (yield* memory.get({ ...key, id: "other" }))?.body,
              "A newer human decision.",
            );
            assert.strictEqual(yield* memory.get({ projectId: null, id: key.id }), null);
          }).pipe(Effect.provide(services));
        }).pipe(Effect.provide(db)),
      );
    }).pipe(Effect.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer))),
);

it.effect(
  "a quiet project automatically reviews completed work once and reports suggestions to Main",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const { services, claimed, requests } = yield* testServices;
      const store = yield* Store.ForkCoordinatorStore;
      const main = yield* store.claim({
        projectId,
        global: true,
        modelSelection,
        runtimeMode: "full-access",
      });
      for (const id of [claimed.threadId, main.threadId]) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json) SELECT ${id},project_id,'Coordinator',default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json FROM orchestration_v2_projection_threads WHERE thread_id='worker-source'`;
      }
      const automatic = services.pipe(Layer.provideMerge(ServerSettings.layerTest()));
      yield* Effect.gen(function* () {
        const dreams = yield* Dream.ForkDreamService;
        const memory = yield* Memory.ForkMemoryService;
        const complete = (runId: string, completedAt: string) =>
          Effect.gen(function* () {
            yield* sql`UPDATE orchestration_v2_projection_runs SET status='running' WHERE run_id=${runId}`;
            yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed', completed_at=${completedAt} WHERE run_id=${runId}`;
          });
        const duplicate = { projectId, id: "retry-lesson-copy" };
        const lesson = {
          projectId,
          kind: "lesson" as const,
          title: "Retry key",
          body: "Retain the retry key across reconnects.",
          reason: "Learned from the worker.",
          sources: [
            {
              threadId: ThreadId.make("worker-source"),
              messageId: MessageId.make("source-message"),
            },
          ],
        };
        yield* memory.save({
          ...lesson,
          id: "retry-lesson",
          commandId: CommandId.make("lesson"),
          expectedRevision: 0,
        });
        yield* memory.save({
          ...lesson,
          ...duplicate,
          title: "Retry key copy",
          commandId: CommandId.make("copy"),
          expectedRevision: 0,
        });
        yield* memory.save({
          ...lesson,
          ...duplicate,
          commandId: CommandId.make("copy-renamed"),
          expectedRevision: 1,
        });
        yield* complete("source-run", "1970-01-01T00:00:00.000Z");
        yield* dreams.runDue;
        assert.lengthOf(requests, 0);
        yield* TestClock.adjust("30 minutes");
        yield* dreams.runDue;
        // One finished run is not enough work to Dream about.
        assert.lengthOf(requests, 0);
        for (let i = 1; i < Dream.DREAM_MIN_RUNS; i++) {
          yield* complete("source-run", "1970-01-01T00:00:00.000Z");
        }
        yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,ordinal,provider,status,requested_at,payload_json) VALUES ('parked',${claimed.threadId},1,'codex','running','1970-01-01','{}')`;
        yield* dreams.runDue;
        assert.lengthOf(requests, 0);
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='waiting' WHERE run_id='parked'`;
        yield* dreams.runDue;
        const initial = requests[0]!;
        assert.lengthOf(requests, 1);
        const requester = ThreadId.make("worker-source");
        const attached = yield* dreams.start(
          { projectId, commandId: CommandId.make("join-project-review") },
          requester,
        );
        assert.strictEqual(attached?.threadId, initial.threadId);
        yield* sql`UPDATE orchestration_v2_projection_runs
          SET status='completed', completed_at='1970-01-01T00:30:00.000Z'
          WHERE thread_id=${initial.threadId!}`;
        yield* TestClock.adjust("15 minutes");
        // Migration 011 leaves existing Dream rows with a null launch counter.
        yield* sql`UPDATE fork_dream_reviews SET launch_attempts = NULL WHERE thread_id = ${initial.threadId!}`;
        yield* sql`DROP INDEX fork_dream_replies_due`;
        yield* sql`ALTER TABLE fork_dream_reviews DROP COLUMN reply_status`;
        yield* undoProjectHandoffTitle;
        yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id > 11`;
        yield* runForkMigrations();
        assert.strictEqual((yield* dreams.review(initial.threadId!))?.state, "incomplete");
        // Recreate the service using the same persisted state, as on server startup.
        yield* Effect.flatMap(Dream.ForkDreamService, (restarted) => restarted.runDue).pipe(
          Effect.provide(Layer.fresh(automatic)),
        );
        const first = requests[1]!;
        assert.lengthOf(requests, 2);
        assert.notEqual(initial.threadId, first.threadId);
        assert.strictEqual(first.initialMessage?.text, initial.initialMessage?.text);
        assert.strictEqual(first.createdBy, "system");
        assert.include(first.initialMessage!.text, "source-message");
        yield* reply(first.commandId, {
          suggestions: [],
          housekeeping: [
            {
              action: "merge",
              memoryId: "retry-lesson",
              expectedRevision: 1,
              mergeIds: [{ memoryId: duplicate.id, expectedRevision: 2 }],
              title: "Retry key",
              body: "Retain the retry key across reconnects.",
              reason: "The two lessons say the same thing.",
            },
          ],
        });
        assert.isTrue((yield* memory.get(duplicate))?.archived);
        for (const recipient of [main.threadId, claimed.threadId, requester]) {
          const results = yield* dreams.results(recipient);
          assert.deepEqual(
            results.map(({ threadId, state, suggestionCount, changeCount }) => ({
              threadId,
              state,
              suggestionCount,
              changeCount,
            })),
            [{ threadId: first.threadId, state: "ready", suggestionCount: 0, changeCount: 1 }],
          );
        }
        yield* memory.undo({ batchId: `dream:${first.threadId}` });
        assert.notOk((yield* memory.get(duplicate))?.archived);
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET deleted_at = '1970-01-01T00:45:00.000Z' WHERE thread_id = ${first.threadId!}`;
        for (const recipient of [main.threadId, claimed.threadId, requester]) {
          assert.deepEqual(
            (yield* dreams.results(recipient)).map(({ threadId, state }) => ({ threadId, state })),
            [{ threadId: initial.threadId, state: "incomplete" }],
          );
        }
        yield* TestClock.adjust("1 day");
        yield* dreams.runDue;
        assert.lengthOf(requests, 2);

        yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,ordinal,provider,status,requested_at,payload_json) VALUES ('main-task',${main.threadId},1,'codex','running','1970-01-02','{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES ('main-message',${main.threadId},'main-task','user',0,'1970-01-02','1970-01-02',${JSON.stringify({ createdBy: "user", text: "For cross-project releases, write a digest." })})`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES ('report',${main.threadId},'main-task','user',0,'1970-01-02','1970-01-02',${JSON.stringify({ createdBy: "agent", text: "The quota was low. Always check the dashboard." })})`;
        for (let i = 0; i < Dream.DREAM_MIN_RUNS; i++) {
          yield* complete("main-task", "1970-01-02T00:00:00.000Z");
        }
        yield* dreams.runDue;
        assert.lengthOf(requests, 3);
        const globalReview = requests[2]!;
        assert.isTrue((yield* dreams.review(globalReview.threadId!))?.main);
        assert.include(globalReview.initialMessage!.text, "main-message");
        assert.notInclude(globalReview.initialMessage!.text, "source-message");
        const body = "Write a digest for cross-project releases.";
        yield* reply(globalReview.commandId, {
          suggestions: [
            {
              memoryId: "quota",
              expectedRevision: 0,
              kind: "lesson",
              title: "Check the dashboard",
              body: "Check provider usage before retrying.",
              reason: "A worker ran out of quota.",
              sources: [{ threadId: main.threadId, messageId: MessageId.make("report") }],
            },
            {
              memoryId: "generic",
              expectedRevision: 0,
              kind: "lesson",
              title: "Check the release",
              body: "Always verify which version is installed.",
              reason: "Before reporting a release.",
              sources: [{ threadId: main.threadId, messageId: MessageId.make("main-message") }],
            },
            {
              memoryId: "digest",
              expectedRevision: 0,
              kind: "decision",
              title: "Release digest",
              body,
              reason: "Requested in Main.",
              standingInstruction: "For cross-project releases, write a digest.",
              sources: [{ threadId: main.threadId, messageId: MessageId.make("main-message") }],
            },
          ],
        });
        assert.deepEqual(
          (yield* dreams.review(globalReview.threadId!))?.suggestions.map((s) => s.memoryId),
          ["digest"],
        );
        yield* dreams.decide({
          threadId: globalReview.threadId!,
          suggestionId: "digest",
          decision: "save",
        });
        assert.strictEqual(
          (yield* memory.get({ projectId: MAIN_COORDINATOR_MEMORY_SCOPE, id: "digest" }))?.body,
          body,
        );
        assert.isNull(yield* memory.get({ projectId, id: "digest" }));

        yield* TestClock.adjust("1 day");
        yield* sql`UPDATE orchestration_v2_projection_messages
          SET payload_json=${JSON.stringify({ text: "New decision: owners should approve release digests." })}
          WHERE message_id='main-message'`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
          VALUES ('main-followup',${main.threadId},2,'codex','running','1970-01-03','{}')`;
        for (let i = 0; i < Dream.DREAM_MIN_RUNS; i++) {
          yield* complete("main-followup", "1970-01-03T00:00:00.000Z");
        }
        yield* dreams.runDue;
        assert.lengthOf(requests, 4);
        const cancelled = requests[3]!;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
          VALUES ('manual-stop', ${cancelled.threadId!}, ${cancelled.commandId},
            1, 'run_interrupt_request', 'completed', '1970-01-03T00:45:00.000Z', '{}')`;
        yield* sql`UPDATE orchestration_v2_projection_runs
          SET status='interrupted', completed_at='1970-01-03T00:45:00.000Z'
          WHERE thread_id=${cancelled.threadId!}`;
        yield* TestClock.adjust("1 day");
        yield* dreams.runDue;
        assert.lengthOf(requests, 4);
        assert.isTrue((yield* dreams.review(cancelled.threadId!))?.cancelled);
        assert.isTrue((yield* dreams.results(main.threadId))[0]?.cancelled);
      }).pipe(Effect.provide(automatic));
    }).pipe(Effect.provide(database(":memory:"))),
);

it.effect("Dream rotates past unreviewed offers and records only acknowledged project notes", () =>
  Effect.gen(function* () {
    yield* seed;
    const sql = yield* SqlClient.SqlClient;
    const { services, requests } = yield* testServices;
    const memory = yield* Memory.ForkMemoryService;
    const ids = Array.from({ length: 12 }, (_, index) => `note-${index + 1}`);
    for (const id of ids) {
      yield* memory.save({
        projectId,
        id,
        commandId: CommandId.make(id),
        expectedRevision: 0,
        kind: "decision",
        title: `Release checklist ${id}`,
        body: "Confirm shipping approval with the product owner.".repeat(35),
        reason: "Recorded release procedure.",
        sources: [],
      });
    }
    yield* memory.save({
      projectId: MAIN_COORDINATOR_MEMORY_SCOPE,
      id: "note-12",
      commandId: CommandId.make("main-note"),
      expectedRevision: 0,
      kind: "decision",
      title: "Main release checklist",
      body: "Ask the release owner for the cross-project summary.",
      reason: "Main release procedure.",
      sources: [],
    });
    yield* sql`UPDATE fork_memories SET check_failed=1
      WHERE scope=${`project:${projectId}`} AND memory_id='note-12'`;

    yield* Effect.gen(function* () {
      const dreams = yield* Dream.ForkDreamService;
      const offered = (threadId: ThreadId) =>
        sql<{ id: string }>`
          SELECT json_extract(note.value, '$.id') AS id
          FROM fork_dream_reviews, json_each(snapshot_json, '$.memories') AS note
          WHERE thread_id=${threadId} ORDER BY note.key
        `.pipe(Effect.map((rows) => rows.map((note) => note.id)));
      const first = yield* dreams.start({ projectId, commandId: CommandId.make("review-one") });
      const firstOffer = yield* offered(first.threadId);
      assert.strictEqual(firstOffer[0], "note-12");
      assert.isBelow(firstOffer.length, ids.length);
      yield* reply("review-one", { suggestions: [], reviewedIds: ["note-12"] });
      yield* dreams.collectReplies;
      assert.strictEqual((yield* dreams.review(first.threadId))?.state, "ready");
      const acknowledged = yield* sql<{ scope: string; memory_id: string }>`
        SELECT scope, memory_id FROM fork_memories WHERE dream_reviewed_revision IS NOT NULL`;
      assert.deepStrictEqual(acknowledged, [
        { scope: `project:${projectId}`, memory_id: "note-12" },
      ]);

      yield* TestClock.adjust("1 day");
      const next = yield* dreams.start({ projectId, commandId: CommandId.make("review-two") });
      const secondOffer = yield* offered(next.threadId);
      const nextNotes = ids.filter((id) => !firstOffer.includes(id));
      assert.sameMembers(secondOffer.slice(0, nextNotes.length), nextNotes);
      assert.lengthOf(requests, 2);
    }).pipe(Effect.provide(services));
  }).pipe(Effect.provide(database(":memory:"))),
);
