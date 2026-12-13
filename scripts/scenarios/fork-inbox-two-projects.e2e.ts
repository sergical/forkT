// oxlint-disable effecttsgo/node-builtin-import -- Replay command approval in disposable workspaces.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { CommandId, ProviderDriverKind, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { APP_DIR, T3_HOME } from "../e2e.config.ts";
import { environmentId, makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Inbox delivers a worker's decision once and respects source replies",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const validationContext =
      "Decide how the API client validates search results before we ship the dashboard.";
    const first = await t3.thread({
      project: await t3.project("API client"),
      title: "Validation review",
      messages: [validationContext],
      model: "question",
    });
    const second = await t3.thread({
      project: await t3.project("Web dashboard"),
      title: "Settings form",
      messages: ["Choose whether the settings form accepts flexible input or only defined fields."],
      model: "question",
    });
    const origin = app.baseUrl ?? "";
    const firstId = ThreadId.make(first.threadId);
    const secondId = ThreadId.make(second.threadId);
    const environment = await runPromise(environmentId(origin));
    const projection = (threadId: ThreadId) =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, origin);
          return yield* client["orchestration.getThreadProjection"]({ threadId });
        }).pipe(Effect.scoped),
      );
    const before = await projection(firstId);
    const pending = before.runtimeRequests.find(
      (request) => request.kind === "user_input" && request.status === "pending",
    );
    const firstQuestion = before.turnItems.find(
      (item) => item.type === "user_input_request" && item.requestId === pending?.id,
    );
    if (!pending || firstQuestion?.type !== "user_input_request" || !firstQuestion.questions[0]) {
      throw new Error("Replay did not leave a question for the first worker.");
    }

    await browser.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await t3.open();
    const main = screen.getByRole("button", "Main coordinator");
    await main.tap();
    await expect(browser).toHaveURL(/fork%3Aglobal%3A/);

    const inbox = screen.getByRole("link", /^Inbox/);
    await expect(screen.getByRole("link", "Inbox 2", { exact: true })).toBeVisible();
    await inbox.tap();
    await expect(browser).toHaveURL(/\/inbox$/);
    const queue = screen.getByRole("main", { exact: true });
    const firstForm = browser.locator("form").filter({ hasText: "Validation review" });
    const secondForm = browser.locator("form").filter({ hasText: "Settings form" });
    await expect(queue.getByText("API client · Validation review")).toBeVisible();
    await expect(queue.getByText(validationContext)).toBeVisible();
    await expect(queue.getByText("Web dashboard · Settings form")).toBeVisible();
    await browser.setViewport({ width: 1280, height: 310 });
    const bottomOrigin = queue.getByRole("link", / · /).last();
    const bottomHref = await bottomOrigin.getAttribute("href");
    await browser.evaluate(() => {
      document.querySelector('[data-scroll-restoration-id="fork-inbox"]')?.scrollBy(0, 110);
      return new Promise<null>((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    const scrollTop = () =>
      browser.evaluate(
        () => document.querySelector('[data-scroll-restoration-id="fork-inbox"]')?.scrollTop ?? 0,
      );
    const position = await scrollTop();
    expect(position).toBeGreaterThan(0);
    await bottomOrigin.tap();
    await expect(browser).toHaveURL(new RegExp(bottomHref + "$"));
    await expect(screen.getByRole("button", /^Strict schemas/)).toBeVisible();
    await browser.evaluate(() => {
      history.back();
      return null;
    });
    await expect(browser).toHaveURL(/\/inbox$/);
    await expect(bottomOrigin).toBeVisible();
    expect(await scrollTop()).toBe(position);
    await browser.setViewport({ width: 1280, height: 800 });
    await app.screenshot("dark-inbox-populated");
    // The agent marked "Strict schemas (Recommended)": Inbox starts with it selected.
    await expect(firstForm.getByText("Recommended", { exact: true })).toBeVisible();
    await expect(firstForm.getByRole("radio", /Strict schemas/)).toBeChecked();
    await firstForm.getByRole("button", "Send answer").tap();
    await secondForm.getByRole("button", "Send answer").tap();
    await expect(queue.getByText("All caught up.")).toBeVisible();
    await expect(screen.getByRole("link", "Inbox", { exact: true })).toBeVisible();
    await expect(screen.getByRole("button", /^Undo decision: .*Settings form/)).toBeVisible();
    await screen.getByRole("button", /^Undo decision: .*Validation review/).tap();
    await expect(firstForm.getByRole("button", "Send answer")).toBeEnabled();
    expect(await browser.evaluate(() => document.activeElement?.textContent?.trim() ?? null)).toBe(
      "Send answer",
    );
    await expect(screen.getByRole("link", "Inbox 1", { exact: true })).toBeVisible();
    await browser.reload();
    await expect(firstForm.getByRole("button", "Send answer")).toBeEnabled();
    await expect(secondForm.getByRole("button", "Send answer")).toBeEnabled();
    await firstForm.getByRole("button", "Send answer").tap();
    await expect
      .poll(
        async () =>
          (await projection(firstId)).runtimeRequests.find((request) => request.id === pending.id)
            ?.status,
        { timeout: 20_000 },
      )
      .toBe("resolved");
    await expect(screen.getByRole("link", "Inbox 1", { exact: true })).toBeVisible();
    await expect(queue.getByText("API client · Validation review")).toHaveCount(0);
    await expect(queue.getByText("Web dashboard · Settings form")).toBeVisible();

    await app.open(`/${environment}/${encodeURIComponent(first.threadId)}`);
    await expect(screen.getByText("plan questions fixture complete", { exact: false })).toHaveCount(
      1,
    );
    await app.open("/inbox");
    await expect(queue.getByText("API client · Validation review")).toHaveCount(0);
    await expect(queue.getByText("Web dashboard · Settings form")).toBeVisible();

    const staleRetry = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, origin);
        return yield* client["orchestration.dispatchCommand"]({
          type: "runtime-request.respond",
          commandId: CommandId.make("scenario-inbox-stale-response"),
          threadId: firstId,
          requestId: pending.id,
          answers: { [firstQuestion.questions[0]!.id]: "Strict schemas (Recommended)" },
        }).pipe(Effect.result);
      }).pipe(Effect.scoped),
    );
    expect(staleRetry._tag).toBe("Failure");
    const afterRetry = await projection(firstId);
    expect(afterRetry.runs.map((run) => run.status)).toEqual(["completed"]);
    expect(
      afterRetry.runtimeRequests
        .filter((request) => request.id === pending.id)
        .map((request) => request.status),
    ).toEqual(["resolved"]);
    expect(
      (await projection(secondId)).runtimeRequests.some(
        (request) => request.kind === "user_input" && request.status === "pending",
      ),
    ).toBe(true);

    await queue.getByRole("link", "Web dashboard · Settings form").tap();
    await expect(browser).toHaveURL(
      new RegExp(encodeURIComponent(second.threadId) + "#inbox-question="),
    );
    await expect(screen.getByRole("button", /^Strict schemas/)).toBeVisible();
    await app.screenshot("dark-inbox-origin");
    await screen.getByRole("button", /^Strict schemas/).tap();
    await expect(screen.getByText("plan questions fixture complete", { exact: false })).toHaveCount(
      1,
    );
    await app.open("/inbox");
    await expect(screen.getByRole("link", "Inbox", { exact: true })).toBeVisible();
    await expect(queue.getByText("All caught up.")).toBeVisible({ timeout: 20_000 });
    await app.screenshot("dark-inbox-empty");
    await browser.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await browser.setViewport({ width: 390, height: 800 });
    await app.open(`/${environment}/${encodeURIComponent(second.threadId)}`);
    const sidebar = screen.getByRole("button", "Toggle main sidebar");
    await sidebar.tap();
    await screen.getByRole("link", "Inbox", { exact: true }).tap();
    await expect(browser).toHaveURL(/\/inbox$/);
    await expect(queue.getByRole("heading", "Inbox")).toBeVisible();
    await expect(sidebar).toHaveAttribute("aria-pressed", "false");
    await app.screenshot("light-inbox-narrow");
    await sidebar.tap();
    await expect(screen.getByRole("button", "Main coordinator")).toBeVisible();
  },
);

test(
  "Inbox advances approvals under a stationary pointer across workspaces",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const apiTitle = "API maintenance";
    const webTitle = "Web dashboard with a workspace name long enough to wrap";
    const api = await t3.project(apiTitle);
    const web = await t3.project(webTitle);
    const binary = NodePath.join(api, "replay-codex");
    const fixture = NodeURL.fileURLToPath(new URL("./inbox-codex-recording.mjs", import.meta.url));
    const recording = NodePath.join(
      APP_DIR,
      "apps/server/src/orchestration-v2/testkit/fixtures/tool_call_read_only_on_request/codex_transcript.ndjson",
    );
    await NodeFSP.writeFile(
      binary,
      `#!/bin/sh\nINBOX_PLAN_RECORDING="${recording}" exec "${process.execPath}" "${fixture}" "$@"\n`,
      { mode: 0o700 },
    );
    const instanceId = ProviderInstanceId.make("inbox-approval-recording");
    const withClient = <A, E>(
      use: (client: Effect.Success<ReturnType<typeof rpcClient>>) => Effect.Effect<A, E>,
    ) => runPromise(rpcClient(T3_HOME, app.baseUrl ?? "").pipe(Effect.flatMap(use), Effect.scoped));
    const previousMode = await withClient((client) =>
      Effect.gen(function* () {
        const previous = (yield* client["server.getSettings"]({})).defaultRuntimeMode;
        yield* client["server.updateSettings"]({
          patch: { defaultRuntimeMode: "approval-required" },
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              displayName: "Recorded command approvals",
              config: { binaryPath: binary, homePath: NodePath.join(api, "codex-home") },
            },
          },
        });
        return previous;
      }),
    );
    const { cli } = makeState(T3_HOME);
    const worker = async (project: string, title: string, prompt: string) => {
      const started = await runPromise(
        cli(
          [
            "thread",
            "start",
            project,
            prompt,
            "--title",
            title,
            "--provider",
            instanceId,
            "--model",
            "gpt-6-luna",
            "--wait",
            "--json",
          ],
          [2],
        ),
      );
      return JSON.parse(started.stdout) as { threadId: string };
    };
    const [short, long] = await (async () => {
      try {
        const short = await worker(
          api,
          "Inspect the API workspace",
          "Request command approval for a short command",
        );
        const long = await worker(
          web,
          "Check the dashboard",
          "Request command approval for a long command",
        );
        await worker(
          api,
          "Read two conversations",
          `Request app access approval for two conversations. Nearby thread: ${short.threadId}`,
        );
        return [short, long] as const;
      } finally {
        await withClient((client) =>
          client["server.updateSettings"]({ patch: { defaultRuntimeMode: previousMode } }),
        );
      }
    })();

    await browser.addInitScript(() => {
      let offline = false;
      const sockets = new Set<WebSocket>();
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          if (new URL(url, location.href).pathname !== "/ws") return;
          sockets.add(this);
          this.addEventListener("close", () => sockets.delete(this), { once: true });
          if (offline) this.close();
        }
      };
      Object.defineProperty(window, "scenarioSocketConnected", {
        get: () => [...sockets].some((socket) => socket.readyState === WebSocket.OPEN),
      });
      Object.defineProperty(navigator, "onLine", { get: () => !offline });
      document.addEventListener("scenario-offline", () => {
        offline = true;
        window.dispatchEvent(new Event("offline"));
        for (const socket of sockets) socket.close();
      });
      document.addEventListener("scenario-online", () => {
        offline = false;
        window.dispatchEvent(new Event("online"));
      });
    });

    await browser.setViewport({ width: 1280, height: 800 });
    await t3.open("/inbox");
    const queue = screen.getByRole("main", { exact: true });
    const approvals = queue.getByRole("button", "Approve", { exact: true });
    const shortUndo = screen.getByRole("button", /^Undo decision: .*Inspect the API workspace/);
    const longUndo = screen.getByRole("button", /^Undo decision: .*Check the dashboard/);
    const readerLinks = queue.getByRole("link", /Read two conversations/);
    const readerUndo = screen.getByRole("button", /^Undo decision: .*Read two conversations/);
    await expect(readerLinks).toHaveCount(2);
    const appCard = queue
      .getByRole("group", "Inbox decision")
      .filter({ has: screen.getByRole("link", /Read two conversations/) })
      .first();
    await expect(
      appCard.getByRole("link", "Inspect the API workspace", { exact: true }),
    ).toHaveAttribute("href", new RegExp(encodeURIComponent(short.threadId) + "$"));
    await appCard.getByText("Approval details", { exact: true }).tap();
    await expect(
      appCard.getByText('Allow the t3-code MCP server to run tool "t3_thread_read"?', {
        exact: true,
      }),
    ).toBeVisible();
    await app.screenshot("app-access-details");
    await appCard.getByRole("button", "Approve", { exact: true }).tap();
    await readerLinks.first().tap();
    const appRequests = screen.getByRole("group", "App access approval", { exact: true });
    await expect(screen.getByText("Waiting for a decision", { exact: true })).toBeVisible();
    await expect(screen.getByText(/^Working for /)).not.toBeVisible();
    await app.screenshot("waiting-conversation");
    await expect(
      appRequests.getByRole("button", "Approve", { exact: true }).first(),
    ).toBeDisabled();
    await appRequests.getByRole("button", "Decline", { exact: true }).last().tap();
    await expect(readerUndo).toHaveCount(2);
    await app.screenshot("app-access-queued-in-conversation");
    await screen.getByRole("link", /^Inbox/).tap();
    await expect(readerLinks).toHaveCount(0);
    await readerUndo.first().press("Enter");
    await expect(readerLinks).toHaveCount(1);
    await readerLinks.first().tap();
    await appRequests.getByRole("button", "Approve", { exact: true }).first().tap();
    await expect(readerUndo).toHaveCount(2);
    const appReceipts = async () => {
      const raw = await NodeFSP.readFile(
        NodePath.join(api, "app-access-receipt.ndjson"),
        "utf8",
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      return raw
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const { id, reply } = JSON.parse(line) as { id: string; reply: unknown };
          return { request: id.split("-").at(-1), reply };
        });
    };
    expect(await appReceipts()).toEqual([]);
    await expect.poll(appReceipts, { timeout: 20_000 }).toEqual([
      { request: "2", reply: { action: "decline" } },
      { request: "1", reply: { action: "accept", content: { persist: "once" } } },
    ]);
    await expect(screen.getByText("Worker received the decision.", { exact: true })).toBeVisible();
    await screen.getByRole("link", /^Inbox/).tap();
    await expect(readerLinks).toHaveCount(0);

    const queueAtOnePosition = async (layout: "desktop" | "phone") => {
      await expect(approvals).toHaveCount(2);
      const position = await approvals.first().boundingBox();
      if (!position) throw new Error("First approval has no click target.");
      await browser.mouse.move(position.x + position.width / 2, position.y + position.height / 2);
      await browser.mouse.down();
      await browser.mouse.up();
      await expect(approvals).toHaveCount(1);
      await app.screenshot(layout + "-next-approval");
      await browser.mouse.down();
      await browser.mouse.up();
      await expect(queue.getByText("All caught up.")).toBeVisible();
      await expect(queue.getByText(/Inspect the API workspace|Check the dashboard/)).toHaveCount(0);
      await expect(shortUndo).toBeVisible();
      await expect(longUndo).toBeVisible();
    };

    const commandReceipt = (folder: string) =>
      NodeFSP.readFile(NodePath.join(folder, "approval-receipt.txt"), "utf8").catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "";
          throw error;
        },
      );
    await approvals.first().tap();
    await expect(approvals).toHaveCount(1);
    await browser.reload();
    await expect(approvals).toHaveCount(2);
    await approvals.first().tap();
    await browser.evaluate(() => {
      document.dispatchEvent(new Event("scenario-offline"));
      return null;
    });
    const deliveryError = screen.getByRole("dialog", "Failed to submit approval decision.");
    await expect(deliveryError).toBeVisible({ timeout: 45_000 });
    expect(await commandReceipt(api)).toBe("");
    await expect(approvals).toHaveCount(2);
    await app.screenshot("approval-restored-offline");
    await browser.evaluate(() => {
      document.dispatchEvent(new Event("scenario-online"));
      return null;
    });
    await expect
      .poll(() => browser.evaluate(() => Reflect.get(window, "scenarioSocketConnected")), {
        timeout: 20_000,
      })
      .toBe(true);
    await deliveryError.getByRole("button", "Dismiss notification").tap();
    await expect(approvals.first()).toBeEnabled();

    await queueAtOnePosition("desktop");
    await app.screenshot("desktop-approvals-queued");
    await shortUndo.tap();
    await longUndo.tap();
    await browser.setViewport({ width: 390, height: 844 });
    await queueAtOnePosition("phone");

    await app.screenshot("phone-approvals-queued");

    // Undo the first decision with the keyboard while the other remains queued.
    await shortUndo.focus();
    await shortUndo.press("Enter");
    await expect(approvals).toHaveCount(1);
    await expect(longUndo).toBeVisible();
    await expect(approvals.first()).toBeFocused();
    await approvals.first().press("Enter");
    await expect(queue.getByText("All caught up.")).toBeVisible();

    const longDismiss = browser
      .locator("[data-inbox-toast]")
      .filter({ has: longUndo })
      .getByRole("button", "Dismiss notification");
    await longDismiss.tap();
    await expect(longUndo).toHaveCount(0);
    expect(await commandReceipt(web)).toBe("");
    await expect
      .poll(() => Promise.all([commandReceipt(api), commandReceipt(web)]), { timeout: 20_000 })
      .toEqual(["Approved\n", "Approved\n"]);
    for (const [thread, project] of [
      [short, api],
      [long, web],
    ] as const) {
      await t3.open(thread);
      await expect(screen.getByText("Worker received the decision.", { exact: true })).toBeVisible({
        timeout: 20_000,
      });
      expect(await NodeFSP.readFile(NodePath.join(project, "approval-receipt.txt"), "utf8")).toBe(
        "Approved\n",
      );
    }
    await browser.setViewport({ width: 1280, height: 800 });
    await t3.open("/inbox");
    await expect(queue.getByText("All caught up.")).toBeVisible();
    await expect(screen.getByRole("link", "Inbox", { exact: true })).toBeVisible();
  },
);
