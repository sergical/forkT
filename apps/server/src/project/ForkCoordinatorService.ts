import { isProviderAvailable } from "@t3tools/contracts/server";
import { type RuntimeMode, type ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ForkCoordinatorError,
  type ForkCoordinator,
  type ForkCoordinatorOpenInput,
  type ForkProjectSuggestions,
  type ForkSuggestProjectsInput,
  forkPayPerTokenRoute,
  forkRoutingPool,
  forkRoutingPoolIndex,
} from "@t3tools/contracts/forkCoordinator";
import {
  CommandId,
  MessageId,
  type ThreadId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ForkCoordinatorStore from "./ForkCoordinatorStore.ts";
import * as ForkRoutedThreads from "./ForkRoutedThreads.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  restrictDispatchModes,
  type DispatchModes,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";

import * as Clock from "effect/Clock";
import { recommendForkRoute, refreshForkRoutingProviders } from "./forkCoordinatorRouting.ts";

export class ForkCoordinatorService extends Context.Service<
  ForkCoordinatorService,
  {
    readonly suggestProjects: (
      input: ForkSuggestProjectsInput,
    ) => Effect.Effect<ForkProjectSuggestions>;
    readonly open: (
      input: ForkCoordinatorOpenInput,
      modeLimit?: DispatchModes,
    ) => Effect.Effect<ForkCoordinator, ForkCoordinatorError>;
    /**
     * Gives a project a coordinator when it has none, so its work gets automatic memory reviews.
     * Leaves an existing one as the user left it, even archived or settled.
     */
    readonly register: (input: {
      readonly projectId: ProjectId;
      readonly modelSelection: ModelSelection;
      readonly runtimeMode: RuntimeMode;
      /** How routing chose the account, when it did. */
      readonly route?: ForkRoutedThreads.ForkRoutedThread;
    }) => Effect.Effect<ThreadId, ForkCoordinatorError>;
  }
>()("t3/project/ForkCoordinatorService") {}

const isCoordinatorError = Schema.is(ForkCoordinatorError);
const JevAnswers = Schema.Struct({
  answers: Schema.Record(
    Schema.String,
    Schema.Struct({
      type: Schema.Literal("noul"),
      noul: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
    }),
  ),
});

export const layer = Layer.effect(
  ForkCoordinatorService,
  Effect.gen(function* () {
    const store = yield* ForkCoordinatorStore.ForkCoordinatorStore;
    const routedThreads = yield* ForkRoutedThreads.optional;
    // Main can delegate several tasks into a new project while the user opens it; one creates it.
    const creating = yield* Semaphore.make(1);
    const saveRoute = (threadId: ThreadId, route: ForkRoutedThreads.ForkRoutedThread) =>
      routedThreads.record(threadId, route).pipe(
        Effect.tapError((error) => Effect.logWarning("Unable to save fork route", error)),
        Effect.mapError(
          () =>
            new ForkCoordinatorError({
              message: "Unable to save how routing chose this account. Retry.",
            }),
        ),
      );
    const projects = yield* ProjectService.ProjectService;
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const http = yield* HttpClient.HttpClient;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const launches = yield* ThreadLaunchService.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const launch = (
      claimed: {
        readonly threadId: ThreadId;
        readonly projectId: ProjectId;
        readonly modelSelection: ModelSelection;
        readonly runtimeMode: RuntimeMode;
      },
      global: boolean,
      interactionMode: ProviderInteractionMode = "default",
    ) =>
      launches.launch({
        commandId: CommandId.make(`open:${claimed.threadId}`),
        threadId: claimed.threadId,
        projectId: claimed.projectId,
        title: ForkCoordinatorStore.defaultCoordinatorTitle(global),
        modelSelection: claimed.modelSelection,
        runtimeMode: claimed.runtimeMode,
        interactionMode,
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "web",
      });
    const live = Effect.fn("ForkCoordinatorService.live")(function* (
      input: ForkCoordinatorOpenInput & { readonly projectId: ProjectId },
    ) {
      const existing = yield* store.get(input);
      const shell = existing === null ? null : yield* threads.getThreadShell(existing.threadId);
      return { existing, shell: shell?.deletedAt === null ? shell : null };
    });
    const ensure = Effect.fn("ForkCoordinatorService.ensure")(function* (
      input: ForkCoordinatorOpenInput & { readonly projectId: ProjectId },
      modeLimit?: DispatchModes,
    ) {
      const { existing, shell } = yield* live(input);
      if (existing !== null && shell !== null) {
        if (shell.archivedAt !== null)
          yield* threads.dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make(
              `reopen:${shell.id}:${DateTime.toEpochMillis(shell.archivedAt)}`,
            ),
            threadId: shell.id,
          });
        if (shell.settledAt != null || shell.settledOverride === "settled") {
          yield* threads.dispatch({
            type: "thread.unsettle",
            commandId: CommandId.make(
              `restore-active:${shell.id}:${DateTime.toEpochMillis(shell.updatedAt)}`,
            ),
            threadId: shell.id,
            reason: "user",
          });
        }
        if (shell.snoozedUntil != null) {
          yield* threads.dispatch({
            type: "thread.unsnooze",
            commandId: CommandId.make(
              `restore-awake:${shell.id}:${DateTime.toEpochMillis(shell.updatedAt)}`,
            ),
            threadId: shell.id,
            reason: "user",
          });
        }
        return {
          projectId: existing.projectId,
          global: input.global,
          threadId: existing.threadId,
        };
      }
      const project = yield* projects.getById(input.projectId);
      if (Option.isNone(project))
        return yield* new ForkCoordinatorError({ message: "The project was not found." });
      const settings = resolveProjectSettings(
        yield* settingsService.getSettings,
        input.projectId,
        project.value,
      ).settings;
      const available = yield* providers.getProviders;
      const chosen = input.modelSelection ?? settings.forkCoordinatorModelSelection ?? undefined;
      const routingInput = {
        allowMainCredits: input.global,
        providers: available,
        settings,
        projectId: input.projectId,
        taskType: "plan" as const,
        defaultSelection:
          chosen ?? settings.defaultModelSelection ?? existing?.modelSelection ?? null,
        fallbackSelection: settings.fallbackModelSelection,
        ...(chosen === undefined
          ? {}
          : { target: { providerInstanceId: chosen.instanceId, model: chosen.model } }),
      };
      const routing =
        settings.forkCoordinatorRouting === undefined
          ? undefined
          : recommendForkRoute({
              ...routingInput,
              ...(yield* refreshForkRoutingProviders(providers, routingInput)),
              now: yield* Clock.currentTimeMillis,
            });
      if (routing?.selection === null)
        return yield* new ForkCoordinatorError({ message: routing.reason });
      const usable = available.filter(
        (provider) =>
          provider.enabled &&
          provider.installed &&
          isProviderAvailable(provider) &&
          settings.projectSettingsOverrides[input.projectId]?.providerInstances?.[
            provider.instanceId
          ]?.enabled !== false &&
          provider.auth.status !== "unauthenticated" &&
          provider.models.length > 0,
      );
      const first = usable[0];
      // Without routing, Automatic still prefers the Plan pool over the chat default model.
      const planPool = forkRoutingPool(settings.forkCoordinatorRoutingSaved?.pools, "plan");
      const pooled = usable
        .filter(
          (provider) =>
            planPool.allowPayPerToken || forkPayPerTokenRoute(provider.auth) === undefined,
        )
        .flatMap((provider) =>
          provider.models.map((model) => ({
            selection: { instanceId: provider.instanceId, model: model.slug },
            rank: forkRoutingPoolIndex(planPool, provider.driver, model.slug),
          })),
        )
        .filter((candidate) => candidate.rank >= 0)
        .toSorted((a, b) => a.rank - b.rank)[0]?.selection;
      const modelSelection =
        routing?.selection ??
        chosen ??
        pooled ??
        settings.defaultModelSelection ??
        (available.some(
          (provider) =>
            provider.instanceId === existing?.modelSelection.instanceId &&
            provider.enabled &&
            provider.installed,
        )
          ? existing?.modelSelection
          : undefined) ??
        (first?.models[0] ? { instanceId: first.instanceId, model: first.models[0].slug } : null);
      if (modelSelection === null)
        return yield* new ForkCoordinatorError({
          message: "Configure a provider in Settings before opening a coordinator.",
        });
      const defaults: DispatchModes = {
        runtimeMode: settings.defaultRuntimeMode,
        interactionMode: "default",
      };
      const ceiling = settingsService.managedPolicy?.limits?.maxRuntimeMode;
      const modes =
        modeLimit === undefined
          ? defaults
          : restrictDispatchModes(restrictDispatchModes(defaults, modeLimit), {
              runtimeMode: ceiling ?? modeLimit.runtimeMode,
              interactionMode: modeLimit.interactionMode,
            });
      const claimed = yield* store.claim({
        ...input,
        modelSelection,
        runtimeMode: modes.runtimeMode,
      });
      if (routing?.selection)
        yield* saveRoute(claimed.threadId, {
          instanceId: routing.selection.instanceId,
          taskType: routing.taskType ?? null,
          reason: routing.reason,
        });
      yield* launch(claimed, input.global, modes.interactionMode);
      return {
        projectId: claimed.projectId,
        global: input.global,
        threadId: claimed.threadId,
        ...(routing === undefined ? {} : { routing }),
      };
    }, creating.withPermits(1));
    const open = Effect.fn("ForkCoordinatorService.open")(
      function* (input: ForkCoordinatorOpenInput, modeLimit?: DispatchModes) {
        const projectId =
          input.projectId ??
          (input.global
            ? yield* folders.ensureScratchProject.pipe(
                Effect.map((scratch) => scratch.projectId),
                // Scratch is off when the T3 home sits inside a Git repository; any project can host.
                Effect.catchTags({
                  ScratchUnavailableError: () =>
                    projects
                      .listPage({ cursor: 0, limit: 100 })
                      .pipe(
                        Effect.map(
                          (page) => page.projects.find((project) => project.archivedAt == null)?.id,
                        ),
                      ),
                }),
              )
            : undefined);
        if (projectId === undefined)
          return yield* new ForkCoordinatorError({
            message: "Choose a project for its coordinator.",
          });
        const coordinator = yield* ensure({ ...input, projectId }, modeLimit);
        // Delivered under its own command, never the launch's, so a retry replays it and
        // concurrent first sends each land.
        if (input.message !== undefined) {
          yield* threads.sendToThread({
            projectId: coordinator.projectId,
            commandId: input.message.commandId,
            threadId: coordinator.threadId,
            messageId: MessageId.make(`message:${input.message.commandId}`),
            text: input.message.text,
            attachments: [],
            mode: "queue",
            createdBy: "user",
            creationSource: "web",
          });
        }
        return coordinator;
      },
      Effect.mapError((error) =>
        isCoordinatorError(error)
          ? error
          : new ForkCoordinatorError({
              message:
                "Could not open the coordinator. Check the project's provider settings and try again.",
            }),
      ),
    );
    const register: ForkCoordinatorService["Service"]["register"] = Effect.fn(
      "ForkCoordinatorService.register",
    )(
      function* (input) {
        const scope = { projectId: input.projectId, global: false };
        const { shell } = yield* live(scope);
        if (shell !== null) return shell.id;
        const { route, ...coordinator } = input;
        const claimed = yield* store.claim({ ...scope, ...coordinator });
        if (route) yield* saveRoute(claimed.threadId, route);
        yield* launch(claimed, false);
        return claimed.threadId;
      },
      creating.withPermits(1),
      Effect.mapError((error) =>
        isCoordinatorError(error)
          ? error
          : new ForkCoordinatorError({ message: "Could not register the project coordinator." }),
      ),
    );
    const suggestProjects = Effect.fn("ForkCoordinatorService.suggestProjects")(
      function* ({ text, titles }: ForkSuggestProjectsInput) {
        if (settingsService.managedPolicy?.limits?.providers?.allowedDrivers !== undefined)
          return "unavailable" as const;
        const { apiKey } = (yield* settingsService.getSettings).forkJev;
        if (!apiKey) return "invalid-key" as const;
        // Jev answers one independent yes/no question per project in the same request.
        const questions = Object.fromEntries(
          titles.map((title, index) => [
            `project_${index}`,
            {
              type: "noul",
              instructions: `Does the message clearly refer to the project ${JSON.stringify(title)} by description or nickname? Use the available project names to disambiguate. Answer no for vague or unrelated requests.`,
            },
          ]),
        );
        const model = "jev-latest";
        const { answers } = yield* http
          .execute(
            HttpClientRequest.post("https://api.typesafe.ai/v1/systemone").pipe(
              HttpClientRequest.bearerToken(apiKey),
              HttpClientRequest.bodyJsonUnsafe({
                model,
                state: { message: text, projects: titles },
                questions,
              }),
            ),
          )
          .pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(HttpClientResponse.schemaBodyJson(JevAnswers)),
            Effect.tapError((error) => Effect.annotateCurrentSpan("error.type", error._tag)),
            Effect.withSpan(`decide ${model}`, {
              kind: "client",
              attributes: {
                "sentry.op": "gen_ai.decide",
                "gen_ai.operation.name": "decide",
                "gen_ai.provider.name": "typesafe",
                "gen_ai.request.model": model,
              },
            }),
          );
        return titles
          .map((_, index) => ({ index, probability: answers[`project_${index}`]?.noul ?? 0 }))
          .filter(({ probability }) => probability >= 0.9)
          .sort((a, b) => b.probability - a.probability)
          .slice(0, 3)
          .map(({ index }) => index);
      },
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.timeout("5 seconds"),
      Effect.catch((error) =>
        Effect.succeed(
          error._tag === "HttpClientError" &&
            (error.response?.status === 401 || error.response?.status === 403)
            ? ("invalid-key" as const)
            : ("unavailable" as const),
        ),
      ),
    );
    return ForkCoordinatorService.of({ open, register, suggestProjects });
  }),
);
