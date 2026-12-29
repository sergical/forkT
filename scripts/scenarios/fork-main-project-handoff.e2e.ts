import { type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { forkProjectReturnRunId } from "@t3tools/contracts/forkCoordinator";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
// oxlint-disable effecttsgo/node-builtin-import -- The scenario provisions the isolated Codex home and warehouse files.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { parseAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { expect } from "e2e";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Main hands work to an independent project thread and receives its result once",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("Warehouse");
    const home = NodePath.join(NodePath.dirname(project), "warehouse-codex");
    await NodeFSP.mkdir(home);
    const instanceId = ProviderInstanceId.make("warehouse-codex");
    const modelSelection = { instanceId, model: "gpt-6.2-sol" };
    const resetsAt = Math.floor((await runPromise(Clock.currentTimeMillis)) / 1000) + 3600;
    const setWindow = (usedPercent: number) =>
      NodeFSP.writeFile(
        NodePath.join(home, "session-window.json"),
        JSON.stringify({
          usedPercent,
          windowDurationMins: 300,
          resetsAt,
        }),
      );
    await setWindow(5);
    const settingsPath = NodePath.join(T3_HOME, "userdata/settings.json");
    const original = await NodeFSP.readFile(settingsPath, "utf8");
    const settings = JSON.parse(original);
    const scope = await Effect.runPromise(Scope.make());
    try {
      const client = await runPromise(
        rpcClient(T3_HOME, app.baseUrl ?? "").pipe(Effect.provideService(Scope.Scope, scope)),
      );
      // Seed Main under the original account so teardown can restore a valid selection.
      const read = (threadId: ThreadId) =>
        runPromise(client["orchestration.getThreadProjection"]({ threadId }));
      const main = await runPromise(client["forkCoordinator.open"]({ global: true }));
      const before = await read(main.threadId);
      settings.forkCoordinatorRouting = {
        excludedDrivers: [],
        excludedInstances: Object.keys(settings.providerInstances),
      };
      settings.defaultModelSelection = modelSelection;
      settings.defaultRuntimeMode = "full-access";
      settings.providerInstances[instanceId] = {
        driver: "codex",
        enabled: true,
        displayName: "Warehouse subscription",
        config: {
          binaryPath: NodeURL.fileURLToPath(
            new URL("./project-task-codex-recording.mjs", import.meta.url),
          ),
          homePath: home,
        },
      };
      await NodeFSP.writeFile(settingsPath, JSON.stringify(settings));
      await runPromise(
        client.subscribeServerConfig({}).pipe(
          Stream.filter((e) =>
            (e.type === "snapshot"
              ? e.config.providers
              : e.type === "providerStatuses"
                ? e.payload.providers
                : []
            ).some((p) => p.instanceId === instanceId && p.installed),
          ),
          Stream.runHead,
          Effect.timeout("60 seconds"),
        ),
      );
      const refresh = async (usedPercent: number) => {
        const { providers } = await runPromise(
          client["server.refreshProviders"]({ instanceId, fresh: true, refreshModels: true }),
        );
        const account = providers.find((p) => p.instanceId === instanceId);
        expect(account?.usageLimits?.windows.find((w) => w.id === "primary")?.usedPercent).toBe(
          usedPercent,
        );
      };
      await refresh(5);
      // The release suite can reuse a Main thread that the onboarding journey already opened.
      await using previous = new AsyncDisposableStack();
      if (before.thread.modelSelection.instanceId !== instanceId) {
        const setModel = (model: typeof before.thread.modelSelection, id: string) =>
          runPromise(
            client["orchestration.dispatchCommand"]({
              type: "thread.model-selection.set",
              threadId: main.threadId,
              commandId: CommandId.make(`handoff:${main.threadId}:${id}`),
              modelSelection: model,
            }),
          );
        await setModel(modelSelection, "warehouse-select-model");
        previous.defer(async () => {
          await setModel(before.thread.modelSelection, "warehouse-restore-model");
        });
      }
      if (before.thread.runtimeMode !== "full-access") {
        const setMode = (runtimeMode: RuntimeMode, id: string) =>
          runPromise(
            client["orchestration.dispatchCommand"]({
              type: "thread.runtime-mode.set",
              threadId: main.threadId,
              commandId: CommandId.make(`handoff:${main.threadId}:${id}`),
              runtimeMode,
            }),
          );
        await setMode("full-access", "warehouse-select-mode");
        previous.defer(async () => {
          await setMode(before.thread.runtimeMode, "warehouse-restore-mode");
        });
      }
      const send = async (text: string, to = /^Message .*Main coordinator$/) => {
        const composer = screen.getByRole("textbox", to);
        await composer.fill(text);
        await expect(
          screen.getByRole("button", { name: "Submit message", exact: true }),
        ).toBeEnabled();
        await composer.press("Enter");
      };
      await t3.open(main);
      await send("Hand off the packing list check to Warehouse.");
      await expect(screen.getByText("Warehouse is checking the shipment.")).toBeVisible({
        timeout: 40_000,
      });
      const receipt = JSON.parse(
        await NodeFSP.readFile(NodePath.join(home, "dispatch.json"), "utf8"),
      );
      const ownerId = ThreadId.make(receipt.threadId);
      expect(ownerId).toMatch(/^fork:project:/);
      expect((await read(main.threadId)).subagents).toHaveLength(0);
      await expect(screen.getByText(/Waiting on .*subagent/)).toHaveCount(0);
      // The running worker lists in its project folder without opening All threads.
      const sidebarRow = screen.getByRole("button", /^Packing list, .*Warehouse$/);
      await expect(sidebarRow).toBeVisible({ timeout: 15_000 });
      await app.screenshot("main-live-progress");
      // Main lists the worker only while the sidebar that already shows it is closed.
      const progress = screen.getByRole("link", /^Packing list\s+Running$/);
      await expect(progress).toHaveCount(0);
      const toggle = screen.getByRole("button", "Toggle main sidebar", { exact: true });
      await toggle.tap();
      await expect(progress).toBeVisible();
      await toggle.tap();
      await expect(progress).toHaveCount(0);
      await sidebarRow.press("Enter");
      await expect(browser).toHaveURL(/project-handoff/);
      const owner = await read(ownerId);
      const projectThreadId = owner.subagents.find(
        (worker) => worker.title === "Packing list",
      )?.childThreadId;
      if (!projectThreadId) throw Error("The coordinator did not start the packing list worker.");
      const task = await read(projectThreadId);
      expect(owner.thread.projectId).toBe(task.thread.projectId);
      expect(task.thread.lineage.parentThreadId).toBe(ownerId);
      expect(task.thread.lineage.rootThreadId).toBe(ownerId);
      await expect(screen.getByText("Waiting for the packing list.")).toBeVisible();
      await app.screenshot("project-owned-packing-list");
      await t3.open(main);
      await send("Confirm that Main is available again.");
      await expect(screen.getByText("Main is available again.", { exact: true })).toBeVisible();
      await NodeFSP.writeFile(NodePath.join(project, "incoming"), "[4,6,7]");
      await NodeFSP.rename(
        NodePath.join(project, "incoming"),
        NodePath.join(project, "packing-list.json"),
      );
      const report = screen.getByText(/Project evidence: 3 parcels weigh 17 kg\.$/);
      await expect(report).toBeVisible();
      await expect(report).toHaveCount(1);
      await expect(sidebarRow).toHaveCount(0);
      const final = await read(main.threadId);
      const returns = final.turnItems.filter(
        (item) => item.type === "notification" && item.detail?.includes(receipt.link),
      );
      expect(returns).toHaveLength(1);
      const result = returns[0];
      expect(result?.type === "notification" && result.outcome).toBe("completed");
      expect(result?.type === "notification" && result.detail).toContain(
        "Check the weight file [done] The weight file is readable.",
      );
      expect(result?.type === "notification" && result.detail).toContain(
        "Write the weight [done] Saved the weight.",
      );
      expect(await NodeFSP.readFile(NodePath.join(project, "weight.txt"), "utf8")).toBe(
        "3 parcels weigh 17 kg.",
      );
      expect(result?.type === "notification" && result.detail).toContain(
        `Project handoff completed from ${receipt.link}.`,
      );
      expect(result?.type === "notification" && result.detail).not.toContain("packing guide");
      await app.screenshot("main-project-result");
      // The correction comes first, and each link opens the reply its label names.
      const detail = (result?.type === "notification" && result.detail) || "";
      const linked = [...detail.matchAll(/^(.+): \[Open\]\((t3-citation:[^)]+)\)$/gm)];
      const replies = (await read(ownerId)).messages;
      expect(
        linked.map(([, label, href]) => {
          const id = parseAssistantCitationHref(href ?? "")?.messageId;
          return [label, replies.find((message) => message.id === id)?.text.split("\n")[0]];
        }),
      ).toEqual([
        ["Correction", "Weight check supplied."],
        ["Reply before the correction", "3 parcels weigh 17 kg."],
      ]);
      await screen.getByRole("link", "Go to quoted response: Weight check supplied.").tap();
      await expect(browser).toHaveURL(
        new RegExp(encodeURIComponent(ownerId) + "#assistant-citation="),
      );
      await expect(screen.getByText("Weight check supplied.", { exact: true })).toBeVisible();
      await t3.open(main);
      await screen.getByRole("link", /^Go to quoted response: 3 parcels weigh 17 kg/).tap();
      await expect(browser).toHaveURL(
        new RegExp(encodeURIComponent(ownerId) + "#assistant-citation="),
      );
      await expect(screen.getByRole("link", { name: "packing guide" })).toHaveAttribute(
        "href",
        "https://example.com/packing-guide",
      );
      expect((await read(projectThreadId)).runs).toHaveLength(1);
      await t3.open(main);
      await screen.getByRole("link", "Thread, Packing list", { exact: true }).last().click();
      await expect(browser).toHaveURL(/project-handoff/);
      await expect(screen.getByText("3 parcels weigh 17 kg.", { exact: true })).toBeVisible();
      // Main's requests get answers from their workers while the coordinator is busy with a person.
      await t3.open({ threadId: ownerId });
      await send("Count the open bays.", /^Message /);
      await expect(screen.getByText("Counting the bays.", { exact: true })).toBeVisible();
      await t3.open(main);
      await send("Check the dock and the seals in Warehouse.");
      const checkTitles = [
        "Check the crate seals.",
        "Check the loading dock.",
        "Record the seals.",
      ];
      await expect
        .poll(
          async () => {
            const workers = (await read(ownerId)).subagents.flatMap(({ title, childThreadId }) =>
              title && childThreadId && checkTitles.includes(title) ? [childThreadId] : [],
            );
            const threads = await Promise.all(workers.map(read));
            return threads
              .filter(({ runs }) => runs[0]?.status === "completed")
              .map(({ thread }) => thread.title)
              .sort();
          },
          { timeout: 30_000 },
        )
        .toEqual(checkTitles);
      const busy = await read(ownerId);
      const chat = busy.messages.find((message) => message.text === "Count the open bays.");
      expect(busy.runs.find((run) => run.id === chat?.runId)?.status).toBe("running");
      await NodeFSP.writeFile(NodePath.join(home, "bays-counted"), "");
      await expect(
        screen.getByText(
          "Warehouse is blocked at bay 4. The seals are counted and the seal record is unverified.",
        ),
      ).toBeVisible({
        timeout: 60_000,
      });
      const coordinator = await read(ownerId);
      const requests = coordinator.messages.filter(
        (message) => message.role === "user" && message.text.includes("Handoff message ID:"),
      );
      expect(requests).toHaveLength(4);
      const checks = requests.slice(1).map((message) => message.runId);
      const notices = (await read(main.threadId)).turnItems.filter((item) => {
        const id = forkProjectReturnRunId(item);
        return id !== null && checks.includes(id);
      });
      expect(notices).toHaveLength(3);
      const [dock, seals, record] = ["Dock access", "Seal count", "Seal record"].map((title) =>
        notices.find((item) => item.type === "notification" && item.detail?.includes(title)),
      );
      if (
        dock?.type !== "notification" ||
        seals?.type !== "notification" ||
        record?.type !== "notification"
      )
        throw Error("Missing project reports.");
      // A blocker and a result the project itself calls unfinished pass through as they are.
      expect(dock.outcome).toBe("updated");
      expect(dock.detail).toContain("Dock access [blocked] Bay 4 is locked.");
      expect(dock.detail).toContain("Dock log [incomplete] No dock log.");
      expect(dock.detail).not.toContain("Evidence check");
      expect(dock.detail).not.toContain("Unverified project reply");
      // Each request got its own worker without a coordinator turn to wait for.
      for (const runId of checks) {
        expect(coordinator.runs.find((run) => run.id === runId)?.startedAt).toBeNull();
        expect(coordinator.subagents.filter((worker) => worker.runId === runId)).toHaveLength(1);
      }
      expect(seals.outcome).toBe("completed");
      expect(seals.detail).toContain("Seal count [done] Six seals verified.");
      // It wrote no reply, so its row names the run and Main reads the submission from that run.
      expect(seals.detail).toContain("The report has no written reply.");
      expect(await NodeFSP.readFile(NodePath.join(home, "seals-report"), "utf8")).toContain(
        "The log is signed.",
      );
      // An edit that changed no file is reopened once, and a failed recheck keeps the reply.
      expect(record.outcome).toBe("updated");
      expect(record.detail).toContain("No matching file change");
      expect(record.detail).toContain("Evidence check failed: The verifier disconnected.");
      expect(record.detail).toContain("Project reply, not verified: [Open](");
      // The check submitted before it failed, so what it said must not replace the first report.
      expect(record.detail).not.toContain("The seal log is locked.");
      const prompts = await NodeFSP.readFile(NodePath.join(home, "turns.ndjson"), "utf8");
      const recordText: string = prompts
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).prompt)
        .find((prompt) => prompt.includes("- Seal record [unverified]"));
      expect(recordText).toMatch(/t3_thread_wait with runId "[^"]+" returns/);
      expect(record.detail).not.toContain("The seal record is saved.");
      expect(
        coordinator.turnItems.filter(
          (item) =>
            item.type === "notification" && item.summary === "Check missing project evidence",
        ),
      ).toHaveLength(2);
      await NodeFSP.access(NodePath.join(home, "evidence-only"));
      await t3.open({ threadId: projectThreadId });
      await expect(screen.getByText("3 parcels weigh 17 kg.", { exact: true })).toBeVisible();

      await browser.setViewport({ width: 390, height: 844 });
      await browser.reload();
      await expect(screen.getByText("3 parcels weigh 17 kg.", { exact: true })).toBeVisible();
      await t3.open(main);
      await screen.getByRole("button", "Toggle main sidebar", { exact: true }).tap();
      await expect(sidebarRow).toHaveCount(0);
      await screen.getByRole("button", "All threads", { exact: true }).tap();
      await expect(sidebarRow).toBeVisible();
      await app.screenshot("project-handoff-narrow");
      await sidebarRow.tap();
      await expect(browser).toHaveURL(new RegExp(encodeURIComponent(projectThreadId) + "$"));
      await expect(screen.getByText("3 parcels weigh 17 kg.", { exact: true })).toBeVisible();
    } finally {
      await NodeFSP.writeFile(settingsPath, original);
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  },
);
