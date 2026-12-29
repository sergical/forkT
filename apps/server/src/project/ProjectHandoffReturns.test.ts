import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { forkProjectReturnMessageId } from "@t3tools/contracts/forkCoordinator";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  findAssistantCitationText,
  parseAssistantCitationHref,
} from "@t3tools/shared/assistantCitations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import {
  makeRun,
  makeThread,
  makeTurnItem,
  TEST_MODEL_SELECTION,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import { layerWithRegistry } from "../../testkit/ProviderReplayHarness.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ForkCoordinatorStore from "./ForkCoordinatorStore.ts";
import { mainReportInstructions } from "./forkCoordinatorInstructions.ts";
import * as ProjectHandoffReturns from "./ProjectHandoffReturns.ts";
import { projectReportSchema } from "./projectHandoffOutcomes.ts";

const project = ThreadId.make("fork:project:dispatch:1");
const main = ThreadId.make("fork:global:1");
const findings = "Toutes les étiquettes 📦 sont vérifiées. ".repeat(40) + "END OF FINDINGS";
const publishLog = `npm publish failed: https://ci.example.com/runs/${"4821/".repeat(40)}log`;
const notes = "Interne Notizen 📦: jede Kiste von Hand geprüft. ".repeat(20) + "END OF NOTES";
/** `shown` is the reply as the page renders it, where it looks for the quote. */
const openings = [
  {
    runId: RunId.make("run:finished"),
    reply: `Counted 17 parcels on dock two.\n\n## Full detail\n\n${notes}`,
    shown: `Counted 17 parcels on dock two.\nFull detail\n${notes}`,
    opening: "Counted 17 parcels on dock two.",
  },
  {
    runId: RunId.make("run:failed"),
    reply: `- \`\`\`sh\n  node count.mjs\n  \`\`\`\n\n${notes}`,
    shown: `node count.mjs\n${notes}`,
    opening: "node count.mjs",
  },
  {
    runId: RunId.make("run:repeated"),
    reply: "Tests passed.\n\nWeb: Tests passed.\nMobile: Tests passed.",
    shown: "Tests passed.\nWeb: Tests passed.\nMobile: Tests passed.",
    opening: "Tests passed.",
  },
  {
    runId: RunId.make("run:empty-heading"),
    reply: "##\n\nAll tests passed.",
    shown: "All tests passed.",
    opening: "All tests passed.",
  },
  {
    runId: RunId.make("run:empty-item"),
    reply: "1.\n   Counted 17 parcels.",
    shown: "Counted 17 parcels.",
    opening: "Counted 17 parcels.",
  },
  {
    runId: RunId.make("run:repeated-link"),
    reply: "Tests passed.\n\n[Web](https://example.org): Tests passed.",
    shown: "Tests passed.\nWeb: Tests passed.",
    opening: "Tests passed.",
  },
  {
    runId: RunId.make("run:repeated-code"),
    reply: "Tests passed.\n\nRan `*.spec.ts`. Tests passed.",
    shown: "Tests passed.\nRan *.spec.ts. Tests passed.",
    opening: "Tests passed.",
  },
  {
    runId: RunId.make("run:repeated-spaces"),
    reply: "Tests  passed.\n\nWeb: Tests passed.",
    shown: "Tests  passed.\nWeb: Tests passed.",
    opening: "Tests  passed.",
  },
  {
    runId: RunId.make("run:file-heading"),
    reply: "## `src/export.ts`\n\nRun `git diff -- src/export.ts` to review.",
    shown: "export.ts\nRun git diff -- src/export.ts to review.",
    opening: "export.ts",
  },
];
const decision =
  "The registry rejected the token. " + "Context. ".repeat(210) + "Rotate it or wait for Friday?";
const layerDatabase = SqlitePersistence.layerMemory;
const layerServer = layerWithRegistry(
  { name: "project-handoff-returns" },
  ProviderAdapterRegistry.layerFromAdapters([
    makeCapturingCodexAdapter(Ref.makeUnsafe<ReadonlyArray<CapturedTurn>>([]), {
      response: "",
      modelSelection: TEST_MODEL_SELECTION,
    }),
  ]),
  { databaseLayer: layerDatabase, runEffectWorker: false },
).pipe(Layer.provideMerge(layerDatabase));
const layerStore = ForkCoordinatorStore.layer.pipe(Layer.provide(layerDatabase));

it.effect("returns a digest to Main whose pointers open the full project report", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const sql = yield* SqlClient.SqlClient;
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const thread = makeThread(project, now, { title: "Dispatch", worktreePath: "/work/dispatch" });
    const outputs = {
      check1: { status: "blocked", result: decision, evidence: publishLog },
      answer2: { status: "done", result: findings, evidence: "node check-labels.mjs" },
      edit3: { status: "done", result: "The log is written.", evidence: "", file: "log.md" },
    };
    const finished = makeRun(project, RunId.make("run:finished"), now, {
      outputSchema: projectReportSchema({
        projectId: ProjectId.make("dispatch"),
        title: "Labels",
        task: "Ship the labels",
        taskType: "build",
        outcomes: [
          { title: "Publish labels", proof: "check" },
          { title: "Audit labels", proof: "answer" },
          { title: "Write the pickup log", proof: "edit" },
        ],
      }),
      output: { value: outputs, submittedAt: DateTime.formatIso(now) },
    });
    const failed = makeRun(project, RunId.make("run:failed"), now, {
      ordinal: 2,
      status: "failed",
      completedAt: now,
    });
    const others = openings
      .slice(2)
      .map(({ runId }, index) =>
        makeRun(project, runId, now, { ordinal: index + 3, status: "failed", completedAt: now }),
      );
    const runs = [finished, failed, ...others];
    const items: ReadonlyArray<OrchestrationV2TurnItem> = [
      ...openings.map(({ runId, reply }, index) =>
        makeTurnItem(project, TurnItemId.make(`reply:${runId}`), now, {
          type: "assistant_message",
          messageId: MessageId.make(`message:reply:${runId}`),
          text: reply,
          streaming: false,
          runId,
          ordinal: index + 2,
        }),
      ),
      makeTurnItem(project, TurnItemId.make("error"), now, {
        type: "error",
        status: "failed",
        failure: makeProviderFailure({ class: "provider_error", message: "Provider stopped." }),
        runId: failed.id,
        ordinal: openings.length + 2,
      }),
    ];
    yield* sink.write({
      events: [
        threadCreatedEvent("event:main", makeThread(main, now, { title: "Main" })),
        threadCreatedEvent("event:thread", thread),
        ...runs.map((run) => runEvent(`event:${run.id}`, "run.created", run)),
        ...items.map((item) => ({
          id: EventId.make(`event:${item.id}`),
          type: "turn-item.updated" as const,
          threadId: project,
          occurredAt: now,
          payload: item,
        })),
      ],
    });
    for (const run of runs) {
      yield* sql`INSERT INTO fork_project_thread_returns
        (run_id, project_thread_id, source_thread_id, environment_id, source_message_id)
        VALUES (${run.id}, ${project}, ${main}, 'env', 'message:request')`;
    }
    const delivered = yield* sink.stream({ afterSequence: 0 }).pipe(
      Stream.map(({ event }) => event),
      Stream.filter((event) => event.type === "message.updated" && event.threadId === main),
      Stream.take(runs.length),
      Stream.runDrain,
      Effect.forkChild,
    );
    yield* Layer.build(
      ProjectHandoffReturns.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
    );
    yield* Fiber.join(delivered);
    const { messages } = yield* store.getThreadRecords(main, ["messages"]);

    const linkIn = (row: string) =>
      parseAssistantCitationHref(/\((t3-citation:[^)]+)\)/.exec(row)?.[1] ?? "");
    // Each quote reads as plain text and finds the start of its reply.
    assert.deepStrictEqual(
      openings.map(({ runId, shown }) => {
        const returned = messages.find(({ id }) => id === forkProjectReturnMessageId(runId));
        const link = linkIn(returned?.notification?.detail ?? "");
        return { quote: link?.text, at: link && findAssistantCitationText(shown, link)?.start };
      }),
      openings.map(({ opening }) => ({ quote: opening, at: 0 })),
    );
    for (const run of [finished, failed]) {
      const returned = messages.find(({ id }) => id === forkProjectReturnMessageId(run.id));
      const text = returned?.text ?? "";
      const row = returned?.notification?.detail ?? "";
      for (const copy of [text, row]) {
        assert.notInclude(copy, "END OF FINDINGS");
        assert.notInclude(copy, "Interne Notizen");
      }
      const link = linkIn(row);
      assert.strictEqual(link?.environmentId, EnvironmentId.make("env"));
      assert.strictEqual(link?.messageId, `message:reply:${run.id}`);
      const ids = [...(/itemId (.*?) returns/.exec(text)?.[1] ?? "").matchAll(/"([^"]+)"/g)];
      const read = yield* Effect.forEach(ids, ([, id]) =>
        store.getTimelinePage(project, {
          itemId: TurnItemId.make(id!),
          view: "activity",
          limit: 1,
        }),
      );
      const full = JSON.stringify(read.map((page) => page.items));
      assert.include(full, "END OF NOTES");
      if (run === finished) {
        for (const copy of [text, row]) {
          assert.include(copy, `[blocked] ${decision}`);
          assert.include(copy, publishLog);
        }
        assert.include(text, `t3_thread_wait with runId "${finished.id}" returns`);
      } else {
        for (const copy of [text, row]) assert.include(copy, "Provider stopped.");
      }
    }

    // Main's last turn also gets the earlier projects' digests, with every open row whole.
    const group = yield* (yield* ForkCoordinatorStore.ForkCoordinatorStore).reportGroup(
      main,
      forkProjectReturnMessageId(failed.id),
    );
    const last = Math.max(...group!.reports.map(({ ordinal }) => ordinal ?? Infinity));
    const prompt = mainReportInstructions(group!, last);
    assert.include(prompt, `[blocked] ${decision}`);
    assert.include(prompt, "Write the pickup log [unverified]");
  }).pipe(Effect.provide([layerServer, layerStore])),
);
