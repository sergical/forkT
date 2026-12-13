// oxlint-disable effecttsgo/node-builtin-import -- Scenario-only isolated Codex home and turn gates.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  CommandId,
  ProviderInstanceId,
  ThreadId,
  forkCoordinatorProjectId,
  forkProjectReturnRunId,
  isForkMainCoordinatorThreadId,
  type RuntimeMode,
  type RunId,
} from "@t3tools/contracts";
import { expect } from "e2e";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const shipmentQuestion = "Should the shipment summary use kilograms or pounds?";

const journeys = [
  {
    request: "For Dispatch Desk, check the packing list and write one shipment summary.",
    title: "Packing list and shipment summary",
    plan: "The packing list and summary are one deliverable.",
    workers: [["Shipment summary", "17 kg across 3 parcels."]],
  },
  {
    request:
      "For Dispatch Desk, keep a selected checkout, restore clipped results, and add Inbox Undo.",
    title: "Checkout, results, and Inbox",
    plan: "Checkout, result display, and Inbox Undo can ship independently.",
    workers: [
      ["Checkout selection", "The selected checkout is preserved."],
      ["Result display", "The full result is restored."],
      ["Inbox Undo", "Undo restores the dismissed item."],
    ],
  },
] as const;

test(
  "Main sends whole requests to the project coordinator before it launches project threads",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("Dispatch Desk");
    const home = NodePath.join(NodePath.dirname(project), "dispatch-desk-codex");
    await NodeFSP.mkdir(home);
    const checkoutPath = NodePath.join(NodePath.dirname(project), "selected-dispatch-checkout");
    await runPromise(
      run("git", ["worktree", "add", "--detach", checkoutPath, "HEAD"], {
        cwd: project,
      }),
    );
    const selectedCheckout = await NodeFSP.realpath(checkoutPath);
    await NodeFSP.writeFile(
      NodePath.join(home, "session-window.json"),
      JSON.stringify({
        usedPercent: 5,
        windowDurationMins: 300,
        resetsAt: Math.floor((await runPromise(Clock.currentTimeMillis)) / 1000) + 3600,
      }),
    );
    const settingsPath = NodePath.join(T3_HOME, "userdata/settings.json");
    const original = await NodeFSP.readFile(settingsPath, "utf8");
    const settings = JSON.parse(original);
    const instanceId = ProviderInstanceId.make("dispatch-desk-codex");
    const modelSelection = { instanceId, model: "gpt-6.2-sol" };
    settings.forkCoordinatorRouting = {
      excludedDrivers: [],
      excludedInstances: Object.keys(settings.providerInstances),
    };
    settings.defaultModelSelection = modelSelection;
    settings.defaultRuntimeMode = "full-access";
    settings.providerInstances[instanceId] = {
      driver: "codex",
      enabled: true,
      config: {
        binaryPath: NodeURL.fileURLToPath(
          new URL("./project-coordinator-codex-recording.mjs", import.meta.url),
        ),
        homePath: home,
      },
    };

    const scope = await Effect.runPromise(Scope.make());
    try {
      const client = await runPromise(
        rpcClient(T3_HOME, app.baseUrl ?? "").pipe(Effect.provideService(Scope.Scope, scope)),
      );
      const snapshot = () =>
        runPromise(
          client["orchestration.subscribeShell"]({}).pipe(
            Stream.filter((event) => event.kind === "snapshot"),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
            Effect.timeout("15 seconds"),
          ),
        );
      await runPromise(client["forkCoordinator.open"]({ global: true }));
      const main = (await snapshot()).snapshot.threads.find((thread) =>
        isForkMainCoordinatorThreadId(thread.id),
      );
      if (!main) throw Error("Main did not open a conversation.");
      const projectId = (await snapshot()).snapshot.projects.find(
        (item) => item.title === "Dispatch Desk",
      )?.id;
      if (!projectId) throw Error("The scenario project is missing.");
      settings.projectSettingsOverrides ??= {};
      settings.projectSettingsOverrides[projectId] = {
        ...settings.projectSettingsOverrides[projectId],
        projectHandoffCheckout: selectedCheckout,
      };
      await NodeFSP.writeFile(settingsPath, JSON.stringify(settings));
      await runPromise(
        client.subscribeServerConfig({}).pipe(
          Stream.filter((event) =>
            (event.type === "snapshot"
              ? event.config.providers
              : event.type === "providerStatuses"
                ? event.payload.providers
                : []
            ).some((provider) => provider.instanceId === instanceId && provider.installed),
          ),
          Stream.runHead,
          Effect.timeout("60 seconds"),
        ),
      );
      await runPromise(
        client["server.refreshProviders"]({ instanceId, fresh: true, refreshModels: true }),
      );

      const read = (threadId: ThreadId) =>
        runPromise(client["orchestration.getThreadProjection"]({ threadId }));
      const openMain = async () => {
        await screen.getByRole("button", "Main coordinator").tap();
        await expect(browser).toHaveURL(/fork%3Aglobal%3A/);
      };
      const setModel = (selection: typeof main.modelSelection, command: string) =>
        runPromise(
          client["orchestration.dispatchCommand"]({
            type: "thread.model-selection.set",
            threadId: main.id,
            commandId: CommandId.make(command),
            modelSelection: selection,
          }),
        );
      await using restoreMain = new AsyncDisposableStack();
      if (main.modelSelection.instanceId !== instanceId) {
        await setModel(modelSelection, "dispatch-desk-select-model");
        restoreMain.defer(async () => {
          await setModel(main.modelSelection, "dispatch-desk-restore-model");
        });
      }
      if (main.runtimeMode !== "full-access") {
        const setMode = (runtimeMode: RuntimeMode, command: string) =>
          runPromise(
            client["orchestration.dispatchCommand"]({
              type: "thread.runtime-mode.set",
              threadId: main.id,
              commandId: CommandId.make(command),
              runtimeMode,
            }),
          );
        await setMode("full-access", "dispatch-desk-select-mode");
        restoreMain.defer(async () => {
          await setMode(main.runtimeMode, "dispatch-desk-restore-mode");
        });
      }

      await t3.open();
      await openMain();

      const projectThreads = async () => {
        const { threads, archivedThreads } = (await snapshot()).snapshot;
        return [...threads, ...archivedThreads].filter(
          (thread) => thread.projectId === projectId && !forkCoordinatorProjectId(thread.id),
        );
      };
      const send = async (text: string) => {
        const composer = screen.getByRole("textbox", /^Message .*Main coordinator$/);
        await composer.fill(text);
        await composer.press("Enter");
      };

      const waitForReceipt = async (index: number) => {
        await expect(
          screen.getByText(`Dispatch Desk accepted ${journeys[index]!.title}.`),
        ).toBeVisible({ timeout: 40_000 });
        const receipts: Array<{ threadId: string; messageId?: string; checkoutPath?: string }> =
          JSON.parse(await NodeFSP.readFile(NodePath.join(home, "handoff-receipts.json"), "utf8"));
        const receipt = receipts[index];
        if (!receipt?.messageId || !receipt.checkoutPath) {
          throw Error("The handoff did not report its inbound message and checkout.");
        }
        return { ...receipt, messageId: receipt.messageId, checkoutPath: receipt.checkoutPath };
      };

      let coordinatorId: ThreadId | undefined;
      const planningRunIds: RunId[] = [];
      const workerIdsByTitle = new Map<string, ThreadId>();
      for (const [index, journey] of journeys.entries()) {
        const baseline = new Set((await projectThreads()).map((thread) => thread.id));
        const newWorkers = async () =>
          (await projectThreads()).filter((thread) => !baseline.has(thread.id));
        if (index === 0) await send(journey.request);
        const receipt = await waitForReceipt(index);
        const destination = ThreadId.make(receipt.threadId);
        expect(forkCoordinatorProjectId(destination)).toBe(projectId);
        expect(receipt.checkoutPath).toBe(selectedCheckout);
        expect(selectedCheckout).not.toBe(await NodeFSP.realpath(project));
        coordinatorId ??= destination;
        expect(destination).toBe(coordinatorId);
        if (index === 0) {
          await screen.getByRole("link", /^Inbox/).tap();
        } else {
          await t3.open({ threadId: destination });
        }
        await expect(screen.getByText(journey.plan, { exact: true })).toBeVisible({
          timeout: 40_000,
        });
        const coordinator = await read(destination);
        const inbound = coordinator.messages.find((message) => message.id === receipt.messageId);
        expect(inbound?.text).toContain(journey.request);
        const planningRun = coordinator.runs.find((run) => run.userMessageId === inbound?.id);
        if (!planningRun)
          throw Error("The coordinator did not start a run for the inbound request.");
        planningRunIds.push(planningRun.id);
        expect(await newWorkers()).toHaveLength(0);
        if (index === 0) {
          await screen.getByRole("button", "Implement plan").tap();
        }
        await NodeFSP.writeFile(NodePath.join(home, `launch-${index}`), "");

        await openMain();
        if (index === 0) {
          await expect(
            screen.getByRole("button", /^Shipment summary, .*Dispatch Desk$/),
          ).toBeVisible({
            timeout: 40_000,
          });
          await app.screenshot("waiting-for-shipment-answer");
        }
        await expect
          .poll(async () => (await newWorkers()).length, { timeout: 40_000 })
          .toBe(journey.workers.length);
        const workers = await newWorkers();
        expect(workers.map((worker) => worker.title).toSorted()).toEqual(
          journey.workers.map(([title]) => title).toSorted(),
        );
        for (const worker of workers) {
          expect(worker.lineage.rootThreadId).toBe(destination);
          workerIdsByTitle.set(worker.title, worker.id);
        }
        if (index === 0) {
          const question = screen.getByText(shipmentQuestion, { exact: true });
          await expect(question).toBeVisible({ timeout: 40_000 });
          await expect(question).toHaveCount(1);
          await send(journeys[1].request);
          const queued = await waitForReceipt(1);
          expect(queued.threadId).toBe(destination);
          expect(queued.messageId).not.toBe(receipt.messageId);
          expect(
            (await read(destination)).runs.find((run) => run.userMessageId === queued.messageId)
              ?.status,
          ).toBe("queued");
          expect(await newWorkers()).toHaveLength(1);
          const waitingRow = screen.getByRole("button", /^Shipment summary, .*Dispatch Desk$/);
          // The queued receipt can move sidebar rows. Open this live question by keyboard.
          await waitingRow.press("Enter");
          await expect(browser).toHaveURL(new RegExp(`/${encodeURIComponent(workers[0]!.id)}$`));
          await expect(screen.getByText(shipmentQuestion, { exact: true })).toBeVisible();
          await screen.getByRole("button", /^Use kilograms/).tap();
          await screen.getByRole("button", /^Submit( answer)?$/).tap();
          await openMain();
          await expect(waitingRow).toHaveCount(0);
        } else {
          await send("How is the Dispatch Desk work going?");
          await expect(
            screen.getByText("Dispatch Desk is still working on the open request.", {
              exact: true,
            }),
          ).toBeVisible();
          expect((await newWorkers()).map((worker) => worker.id).toSorted()).toEqual(
            workers.map((worker) => worker.id).toSorted(),
          );
        }
        await NodeFSP.writeFile(NodePath.join(home, `idle-${index}`), "");
        await NodeFSP.writeFile(NodePath.join(home, `finish-${index}`), "");
      }

      for (const [index, journey] of journeys.entries()) {
        for (const [, result] of journey.workers) {
          await expect(screen.getByText(result, { exact: true })).toBeVisible({
            timeout: 40_000,
          });
          await expect(screen.getByText(result, { exact: true })).toHaveCount(1);
        }
        for (const [title] of journey.workers) {
          const cwd = await NodeFSP.readFile(NodePath.join(home, `cwd-${title}`), "utf8");
          expect(cwd).toBe(selectedCheckout);
        }
        if (index === 0) {
          await expect(screen.getByText(shipmentQuestion, { exact: true })).toHaveCount(1);
        }
        const mainResult = await read(main.id);
        expect(
          mainResult.turnItems.filter(
            (item) => forkProjectReturnRunId(item) === planningRunIds[index],
          ),
        ).toHaveLength(1);
        for (const [title, result] of journey.workers) {
          await screen.getByRole("link", `Thread, ${title}`, { exact: true }).last().click();
          await expect(screen.getByText(result, { exact: true })).toBeVisible();
          await openMain();
        }
      }
      await app.screenshot("main-project-coordinator-results");

      const siblingRows = journeys[1].workers.map(([title, result]) => {
        const threadId = workerIdsByTitle.get(title);
        if (!threadId) throw Error(`Missing worker thread for ${title}.`);
        return {
          row: screen.getByRole("button", new RegExp(`^${title}, .*Dispatch Desk$`)),
          threadId,
          result,
        };
      });
      const folder = screen.getByRole("button", /^Dispatch Desk(?:,|$)/);
      const coordinator = screen.getByRole("button", "Coordinator Dispatch Desk", { exact: true });
      const showThreads = screen.getByRole("button", "Show threads", { exact: true });
      const hideThreads = screen.getByRole("button", "Hide threads", { exact: true });
      const expectHandoffsHidden = async () => {
        await expect(screen.getByRole("button", /^Shipment summary, .*Dispatch Desk$/)).toHaveCount(
          0,
        );
        for (const { row } of siblingRows) await expect(row).toHaveCount(0);
      };
      await expect(coordinator).toBeVisible();
      await expect(showThreads).toBeVisible();
      await expectHandoffsHidden();
      await showThreads.tap();
      await expect(siblingRows[0]!.row).toBeVisible();
      await browser.reload();
      await expect(coordinator).toBeVisible();
      await expect(showThreads).toBeVisible();
      await expectHandoffsHidden();
      await app.screenshot("show-threads-after-reload");
      await showThreads.press("Enter");
      await expect(hideThreads).toBeVisible();
      for (const { row } of siblingRows) await expect(row).toBeVisible();
      await app.screenshot("all-threads-open");
      for (const [index, { row, threadId, result }] of siblingRows.entries()) {
        if (index === 1) await row.press("Enter");
        else await row.tap();
        await expect(browser).toHaveURL(new RegExp(`/${encodeURIComponent(threadId)}$`));
        await expect(screen.getByText(result, { exact: true })).toBeVisible();
      }
      await hideThreads.tap();
      await expectHandoffsHidden();
      await folder.tap();
      await expect(folder).toHaveAttribute("aria-expanded", "false");
      await expect(showThreads).toHaveCount(0);
      await expect(coordinator).toHaveCount(0);
      await expectHandoffsHidden();
      await app.screenshot("entire-project-closed");
    } finally {
      await NodeFSP.writeFile(settingsPath, original);
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  },
);
