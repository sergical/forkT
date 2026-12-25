import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { type ServerProvider } from "@t3tools/contracts/server";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { DEFAULT_FORK_ROUTING_POOLS } from "@t3tools/contracts/forkCoordinator";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ForkCoordinatorService from "./ForkCoordinatorService.ts";
import * as ForkCoordinatorStore from "./ForkCoordinatorStore.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";

const projectId = ProjectId.make("project-a");
const threadId = ThreadId.make("coordinator-thread");
const record = {
  scope: `project:${projectId}`,
  projectId,
  generation: 1,
  threadId,
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
  runtimeMode: "full-access" as const,
};
const message = { commandId: CommandId.make("home-send-1"), text: "Plan the next change" };

const harness = (
  existing: boolean,
  scratch = true,
  settings = DEFAULT_SERVER_SETTINGS,
  providers: readonly ServerProvider[] = [],
  archivedAt: string | null = null,
) => {
  const launched: Array<ThreadLaunchService.ThreadLaunchInput> = [];
  const dispatched: Array<string> = [];
  const sent: Array<ThreadManagement.ThreadManagementSendInput> = [];
  const claims: Array<string> = [];
  const layer = ForkCoordinatorService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        Layer.mock(ForkCoordinatorStore.ForkCoordinatorStore)({
          get: () => Effect.succeed(existing ? record : null),
          claim: (input) => {
            claims.push(input.projectId);
            return Effect.succeed({ ...record, modelSelection: input.modelSelection });
          },
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          ensureScratchProject: scratch
            ? Effect.succeed({ projectId: ProjectId.make("scratch") })
            : Effect.fail(
                new ManagedProjectFolders.ScratchUnavailableError({ baseDir: "/repo/.t3" }),
              ),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome({ id: projectId } as never),
          listPage: () =>
            Effect.succeed({
              projects: [
                { id: ProjectId.make("archived"), archivedAt: "2026-01-01T00:00:00.000Z" },
                { id: projectId, archivedAt: null },
              ] as never,
              nextCursor: null,
            }),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed(settings),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers),
          refreshInstance: () => Effect.succeed(providers),
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) => {
            launched.push(input);
            return Effect.succeed({} as never);
          },
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({ id: threadId, projectId, deletedAt: null, archivedAt } as never),
          dispatch: (command) => {
            dispatched.push(command.type);
            return Effect.succeed({} as never);
          },
          sendToThread: (input) => {
            sent.push(input);
            return Effect.succeed({} as never);
          },
        }),
      ),
    ),
  );
  return { launched, sent, claims, dispatched, layer };
};

const open = (layer: Layer.Layer<ForkCoordinatorService.ForkCoordinatorService>) =>
  Effect.gen(function* () {
    const service = yield* ForkCoordinatorService.ForkCoordinatorService;
    return yield* service.open({
      projectId,
      global: false,
      modelSelection: record.modelSelection,
      message,
    });
  }).pipe(Effect.provide(layer));

it.effect("asks Jev once for the draft and offers only confident projects in relevance order", () =>
  Effect.gen(function* () {
    const input = { text: "Fix the site and iOS app", titles: ["Web", "API", "Mobile"] };
    const requests: Request[] = [];
    const suggest = (apiKey: string) =>
      ForkCoordinatorService.ForkCoordinatorService.pipe(
        Effect.flatMap((service) => service.suggestProjects(input)),
        Effect.provide(
          harness(true, true, { ...DEFAULT_SERVER_SETTINGS, forkJev: { apiKey } }).layer,
        ),
        Effect.provideService(FetchHttpClient.Fetch, async (url, init) => {
          requests.push(new Request(url, init));
          return Response.json({
            answers: {
              project_0: { type: "noul", noul: 0.95 },
              project_1: { type: "noul", noul: 0.55 },
              project_2: { type: "noul", noul: 0.98 },
            },
          });
        }),
      );
    yield* suggest("");
    assert.lengthOf(requests, 0);
    assert.deepStrictEqual(yield* suggest("test-key"), [2, 0]);
    assert.lengthOf(requests, 1);
    const request = requests[0]!;
    assert.strictEqual(request.headers.get("authorization"), "Bearer test-key");
    assert.strictEqual(request.redirect, "error");
    const body = yield* Effect.promise(() => request.json());
    assert.deepInclude(body, { state: { message: input.text, projects: input.titles } });
  }),
);

it.effect.each([
  ["a new", false],
  ["an existing", true],
] as const)("sends the home message to %s coordinator under its own command", ([, existing]) =>
  Effect.gen(function* () {
    const { launched, sent, layer } = harness(existing);
    assert.strictEqual((yield* open(layer)).threadId, threadId);
    assert.strictEqual(launched.length, existing ? 0 : 1);
    assert.strictEqual(launched[0]?.initialMessage, undefined);
    assert.deepStrictEqual(
      sent.map(({ threadId, commandId, messageId, text, mode }) => ({
        threadId,
        commandId,
        messageId,
        text,
        mode,
      })),
      [
        {
          threadId,
          commandId: message.commandId,
          messageId: MessageId.make("message:home-send-1"),
          text: message.text,
          mode: "queue",
        },
      ],
    );
  }),
);

it.effect.each([
  ["creates a coordinator for a project without one", false],
  ["leaves an archived coordinator archived", true],
] as const)("registering a project's coordinator for Main's task %s", ([, existing]) =>
  Effect.gen(function* () {
    const archived = "2026-12-01T00:00:00.000Z";
    const { launched, dispatched, layer } = harness(
      existing,
      true,
      DEFAULT_SERVER_SETTINGS,
      [],
      archived,
    );
    yield* Effect.gen(function* () {
      const service = yield* ForkCoordinatorService.ForkCoordinatorService;
      yield* service.register({
        projectId,
        modelSelection: record.modelSelection,
        runtimeMode: "auto",
      });
    }).pipe(Effect.provide(layer));
    assert.deepStrictEqual(
      [launched.map((input) => input.threadId), dispatched],
      [existing ? [] : [threadId], []],
    );
  }),
);

it.effect.each([
  ["the scratch workspace", true, "scratch"],
  // Scratch is off when the T3 home sits inside a Git repository.
  ["an open project when scratch is off", false, projectId],
] as const)("hosts the main coordinator in %s when no project is given", ([, scratch, host]) =>
  Effect.gen(function* () {
    const { claims, sent, layer } = harness(false, scratch);
    yield* Effect.gen(function* () {
      const service = yield* ForkCoordinatorService.ForkCoordinatorService;
      return yield* service.open({ global: true, modelSelection: record.modelSelection, message });
    }).pipe(Effect.provide(layer));
    assert.deepStrictEqual(claims, [host]);
    assert.strictEqual(sent[0]?.text, message.text);
  }),
);

it.effect.each([true, false])(
  "uses the eligible subscription when opening coordinator (global=%s)",
  (global) =>
    Effect.gen(function* () {
      const codex = record.modelSelection.instanceId;
      const claude = ProviderInstanceId.make("claudeAgent");
      const snapshot = (
        driver: string,
        instanceId: ProviderInstanceId,
        slug: string,
        usedPercent: number,
      ): ServerProvider => ({
        instanceId,
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "1970-01-01T00:00:00.000Z",
        models: [{ slug, name: slug, isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: "1970-01-01T00:00:00.000Z",
          windows: [
            {
              id: driver === "claude" ? "seven_day" : "secondary",
              label: "Weekly",
              kind: "weekly",
              usedPercent,
              resetsAt:
                driver === "claude" ? "1970-01-04T10:00:00.000Z" : "1970-01-04T04:00:00.000Z",
            },
          ],
        },
      });
      const excluded = { instanceId: claude, model: "claude-opus-5-5" };
      const settings: ServerSettingsValue = {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: excluded,
        forkCoordinatorRouting: {
          excludedDrivers: [ProviderDriverKind.make("claude")],
          excludedInstances: [],
          pools: DEFAULT_FORK_ROUTING_POOLS,
        },
      };
      const { launched, layer } = harness(false, true, settings, [
        snapshot("claude", claude, excluded.model, 96),
        snapshot("codex", codex, "gpt-6-2-sol", 46),
      ]);
      yield* Effect.gen(function* () {
        const service = yield* ForkCoordinatorService.ForkCoordinatorService;
        const opened = yield* service.open({ global, projectId });
        assert.deepEqual(opened.routing?.limitingWindow, {
          label: "Weekly",
          remainingPercent: 54,
          resetsAt: "1970-01-04T04:00:00.000Z",
        });
        assert.deepEqual(
          launched.map((launch) => launch.modelSelection),
          [{ instanceId: codex, model: "gpt-6-2-sol" }],
        );
        const refused = yield* service
          .open({ global, projectId, modelSelection: excluded })
          .pipe(Effect.result);
        assert.strictEqual(refused._tag, "Failure");
        assert.strictEqual(launched.length, 1);
      }).pipe(Effect.provide(layer));

      // The coordinator model setting is the user's pick, so it opens even outside every pool.
      const astra = { instanceId: codex, model: "gpt-6-2-astra" };
      const picked = harness(false, true, { ...settings, forkCoordinatorModelSelection: astra }, [
        snapshot("codex", codex, astra.model, 46),
      ]);
      yield* Effect.gen(function* () {
        const service = yield* ForkCoordinatorService.ForkCoordinatorService;
        yield* service.open({ global, projectId });
      }).pipe(Effect.provide(picked.layer));
      assert.deepEqual(
        picked.launched.map((launch) => launch.modelSelection),
        [astra],
      );

      // Routing off and Automatic: the Plan pool still wins over a flagship chat default.
      const codexModels = snapshot("codex", codex, astra.model, 46);
      // Turned off for this project, so Automatic skips it.
      const codexWork = ProviderInstanceId.make("codex-work");
      const automatic = harness(
        false,
        true,
        {
          ...DEFAULT_SERVER_SETTINGS,
          defaultModelSelection: astra,
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [codexWork]: { enabled: false } } },
          },
        },
        [
          snapshot("codex", codexWork, "gpt-6-2-sol", 0),
          // Listed first, but an API key bills per token, which the Plan pool does not allow.
          {
            ...snapshot("codex", ProviderInstanceId.make("codex-api-key"), "gpt-6-2-sol", 0),
            auth: { status: "authenticated", type: "apiKey" },
          },
          {
            ...codexModels,
            models: [
              ...codexModels.models,
              { slug: "gpt-6-2-sol", name: "gpt-6-2-sol", isCustom: false, capabilities: null },
            ],
          },
        ],
      );
      yield* Effect.gen(function* () {
        const service = yield* ForkCoordinatorService.ForkCoordinatorService;
        yield* service.open({ global, projectId });
      }).pipe(Effect.provide(automatic.layer));
      assert.deepEqual(
        automatic.launched.map((launch) => launch.modelSelection),
        [{ instanceId: codex, model: "gpt-6-2-sol" }],
      );
    }),
);
