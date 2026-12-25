import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { MAIN_COORDINATOR_MEMORY_SCOPE } from "@t3tools/contracts/forkMemory";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
/// <reference lib="dom" />
// oxlint-disable effecttsgo/node-builtin-import -- The isolated Codex peer uses the native process protocol.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A quiet project returns an automatic Dream to its chat for a source-backed decision",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("Release notes");
    const source = await t3.thread({
      project,
      title: "Handoff agreement",
      messages: ["Start"],
    });
    await t3.open(source);
    const input = screen.getByRole("textbox", /^Message /);
    await input.fill(
      "For cross-team handoffs, include the original request link. When Main says something works, say what was checked and what was observed. The fax service has been removed." +
        " Verification is about the behavior the user can actually see, including the conditions under which it was checked.".repeat(
          7,
        ),
    );
    await input.press("Enter");
    await expect(screen.getByText("second fixture turn complete")).toBeVisible();
    const origin = app.baseUrl ?? "";
    const instanceId = ProviderInstanceId.make("dream-recording");
    const modelSelection = { instanceId, model: "gpt-6-luna" };
    const setup = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, origin);
        const projection = yield* client["orchestration.getThreadProjection"]({
          threadId: ThreadId.make(source.threadId),
        });
        const evidence = projection.messages.find(
          (m) => m.role === "user" && m.createdBy === "user",
        );
        if (!evidence) throw new Error("The source conversation has no user message.");
        const projectId = projection.thread.projectId;
        yield* client["forkMemory.save"]({
          commandId: CommandId.make("seed-main-inbox"),
          projectId: MAIN_COORDINATOR_MEMORY_SCOPE,
          id: "inbox-cards",
          expectedRevision: 0,
          kind: "fact",
          title: "Inbox decisions use stackable undo toasts",
          body: "Keep answered cards visible until Undo expires.",
          reason: "Previous agreement.",
          sources: [],
        });
        yield* client["forkMemory.save"]({
          commandId: CommandId.make("seed-new-inbox"),
          projectId,
          id: "inbox-undo",
          expectedRevision: 0,
          kind: "decision",
          title: "Remove queued Inbox cards immediately and keep Undo in the toast",
          body: "Remove the card and offer Undo for twelve seconds.",
          reason: "Updated agreement.",
          sources: [{ threadId: projection.thread.id, messageId: evidence.id }],
        });
        yield* client["forkMemory.save"]({
          commandId: CommandId.make("seed-old-handoff"),
          projectId,
          id: "project-handoffs",
          expectedRevision: 0,
          kind: "decision",
          title: "Project handoffs",
          body: "Send work to the responsible project.",
          reason: "Existing agreement.",
          sources: [{ threadId: projection.thread.id, messageId: evidence.id }],
        });
        yield* client["forkMemory.save"]({
          commandId: CommandId.make("seed-fax"),
          projectId,
          id: "fax",
          expectedRevision: 0,
          kind: "decision",
          title: "Fax handoffs",
          body: "Fax a copy on Fridays.",
          reason: "Previous agreement.",
          sources: [],
        });
        for (const id of ["release-day", "release-day-copy"]) {
          yield* client["forkMemory.save"]({
            commandId: CommandId.make(`seed-${id}`),
            projectId,
            id,
            expectedRevision: 0,
            kind: "lesson",
            title: "Release day",
            body: id === "release-day" ? "Releases run on Fridays." : "Ship on Fridays.",
            reason: "Learned while shipping.",
            sources: [{ threadId: projection.thread.id, messageId: evidence.id }],
          });
        }
        yield* client["forkMemory.save"]({
          commandId: CommandId.make("seed-legacy-overlap"),
          projectId,
          id: "release-day-copy",
          expectedRevision: 1,
          kind: "lesson",
          title: "Release day",
          body: "Releases run on Fridays.",
          reason: "The two older notes converged on the same wording.",
          sources: [{ threadId: projection.thread.id, messageId: evidence.id }],
        });
        return { projectId, evidence };
      }).pipe(Effect.scoped),
    );
    const peer = NodeURL.fileURLToPath(new URL("./dream-codex-recording.mjs", import.meta.url));
    const binary = NodePath.join(project, "dream-codex");
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    await NodeFSP.writeFile(
      binary,
      `#!/bin/sh\nexport DREAM_PROJECT_ID=${quote(setup.projectId)}\nexec ${quote(process.execPath)} ${quote(peer)} "$@"\n`,
      { mode: 0o700 },
    );
    const requester = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, origin);
        yield* client["server.updateSettings"]({
          patch: {
            // Capture would call a real text model and revise notes this scenario checks.
            forkAutomaticMemoryCapture: false,
            projectSettingsOverrides: { [setup.projectId]: { defaultRuntimeMode: "full-access" } },
          },
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              displayName: "Recorded review",
              config: { binaryPath: binary, homePath: NodePath.join(project, "codex-home") },
            },
          },
        });
        return yield* client["forkCoordinator.open"]({
          global: false,
          projectId: setup.projectId,
          modelSelection,
        });
      }).pipe(Effect.scoped),
    );

    await t3.open(requester);
    const requestReview = async (text: string) => {
      const composer = screen.getByRole("textbox", /^Message /);
      await composer.fill(text);
      await composer.press("Enter");
    };
    await t3.thread({
      project,
      title: "Implement the handoff",
      messages: ["Add the request link to outgoing handoffs."],
    });
    await app.open("/settings/memories");
    await screen.getByRole("button", "New note").tap();
    const title = screen.getByRole("textbox", "Title", { exact: true });
    await title.fill("Release schedule");
    const body = screen.getByRole("textbox", "What to remember");
    await body.fill("Ship the weekly release on Friday.");
    await screen.getByRole("combobox", "Save to").tap();
    await screen.getByRole("option", "Release notes").tap();
    await screen.getByRole("button", "Save memory").tap();
    await expect(screen.getByRole("link", "Release schedule")).toBeVisible();
    await expect(body).toHaveValue("Ship the weekly release on Friday.");
    await app.screenshot("saved-memory");
    const tabs = screen.getByRole("navigation", "Memories");
    const pendingReview = tabs.getByRole("button", /^Review\s*1$/);
    await tabs.getByRole("button", "Settings").tap();
    await expect(screen.getByRole("switch", "Automatic Dream reviews")).toBeVisible();
    await expect(pendingReview).toBeVisible();
    await app.screenshot("pending-comparison");
    await tabs.getByRole("button", "Activity").tap();
    await expect(screen.getByRole("heading", "Dream history")).toBeVisible();
    await pendingReview.tap();
    await screen.getByText(/Inbox decisions use stackable undo toasts/).tap();
    await expect(screen.getByText("Keep answered cards visible until Undo expires.")).toBeVisible();
    await app.screenshot("compare-main");
    await screen.getByRole("button", "Replace Main’s note").tap();
    await expect(screen.getByRole("button", "Replace Main’s note")).toHaveCount(0);
    await expect(pendingReview).toHaveCount(0);
    const updated = await runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, origin);
          return yield* client["forkMemory.get"]({
            projectId: MAIN_COORDINATOR_MEMORY_SCOPE,
            id: "inbox-cards",
          });
        }),
      ),
    );
    expect(updated?.body).toBe("Remove the card and offer Undo for twelve seconds.");
    expect(updated?.sources).toHaveLength(0);
    await app.open("/settings/memories#dream-model");
    const automatic = screen.getByRole("switch", "Automatic Dream reviews", { exact: true });
    await expect(automatic).toHaveAttribute("aria-checked", "true");
    await automatic.tap();
    await expect(automatic).toHaveAttribute("aria-checked", "false");
    // Advance the persisted due time and run count in the isolated scenario profile; the real scheduler must launch the review.
    {
      using db = new NodeSqlite.DatabaseSync(NodePath.join(T3_HOME, "userdata/statev2.sqlite"), {
        timeout: 5_000,
      });
      const due = db
        .prepare("UPDATE fork_dream_pending SET due_at = ?, run_count = 3 WHERE coordinator_id = ?")
        .run("1970-01-01T00:00:00.000Z", requester.threadId);
      expect(Number(due.changes)).toBe(1);
    }
    await app.open("/settings/memories#dream-model");
    await expect(automatic).toHaveAttribute("aria-checked", "false");
    await app.screenshot("dream-settings");
    await automatic.tap();
    await expect(automatic).toHaveAttribute("aria-checked", "true");
    await t3.open(requester);
    const dream = screen.getByRole("button", /^Dream · 3 suggestions$/);
    const panel = screen.getByRole("dialog", "Dream", { exact: true });
    const activity = panel.getByRole("button", "Activity", { exact: true });
    const composer = screen.getByRole("textbox", /^Message /);
    await composer.fill("Keep this draft while I review.");
    await dream.press("Enter");
    const updateNote = panel.getByRole("button", "Update note", { exact: true });
    await expect(updateNote).toBeVisible();
    await browser.evaluate(async () => {
      const popup = document.querySelector('[data-slot="popover-popup"]');
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await Promise.allSettled((popup?.getAnimations() ?? []).map((a) => a.finished));
      return null;
    });
    await app.screenshot("dream-panel-desktop");
    await panel.getByRole("button", "Say what was checked").tap();
    await panel.getByText("Reason and sources", { exact: true }).press("Enter");
    await panel.getByRole("link", "Open source message").tap();
    await screen.getByRole("link", "Back to Dream review").tap();
    await expect(panel.getByRole("button", "Save note", { exact: true })).toBeVisible();
    await panel.getByRole("button", "Project handoffs").tap();
    await expect(composer).toHaveText("Keep this draft while I review.");
    await browser.setViewport({ width: 390, height: 844 });
    await expect(updateNote).toBeVisible();
    await app.screenshot("dream-panel-narrow");
    const getMemory = (id: string) =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, origin);
          return yield* client["forkMemory.get"]({ projectId: setup.projectId, id });
        }).pipe(Effect.scoped),
      );
    const beforeReview = await getMemory("project-handoffs");
    expect((await getMemory("release-day-copy"))?.archived).toBe(true);
    await updateNote.tap();
    await expect(
      panel.getByRole("region", "Fax handoffs").getByRole("button", "Archive", { exact: true }),
    ).toBeVisible();
    await expect(screen.getByRole("button", /^Dream · 2 suggestions$/)).toBeVisible();
    await app.screenshot("dream-undo");
    await panel
      .getByRole("region", "Project handoffs")
      .getByRole("button", "Undo", { exact: true })
      .tap();
    await expect(updateNote).toBeVisible();
    expect((await getMemory("project-handoffs"))?.body).toBe(beforeReview?.body);
    await updateNote.press("Escape");
    await expect(panel).not.toBeVisible();
    await expect(composer).toHaveText("Keep this draft while I review.");
    await composer.fill("");
    await browser.setViewport({ width: 1280, height: 800 });
    await dream.press("Enter");
    await activity.tap();
    const receipt = panel.getByRole(
      "link",
      /Dream (?:saved|changed) 1 note · (?:Review )?3 suggestions/i,
    );
    await expect(receipt).toBeVisible();
    await app.screenshot("dream-activity");
    const reviewHref = await receipt.getAttribute("href");
    if (!reviewHref) throw new Error("The review receipt has no destination.");
    await app.open("/settings/memories#review");
    await expect(screen.getByRole("region", "Project handoffs")).toBeVisible();
    await app.screenshot("memory-queue");
    await app.open(reviewHref);
    const review = screen.getByRole("dialog", "Dream review");
    // Housekeeping is already applied; one tap puts the note back.
    const housekeeping = review.getByRole("region", "Changes Dream made");
    await expect(housekeeping.getByText("Release day", { exact: false })).toBeVisible();
    const update = review.getByRole("region", "Project handoffs");
    const addition = review.getByRole("region", "Say what was checked");
    await addition.getByRole("button", "Say what was checked").tap();
    await expect(
      addition
        .getByText("When Main says something works, say what was checked and what was observed.")
        .first(),
    ).toBeVisible();
    await update.getByRole("button", "Project handoffs").tap();
    await expect(update.getByRole("link", "Open source message")).not.toBeVisible();
    expect((await getMemory("project-handoffs"))?.body).toBe(beforeReview?.body);
    expect(await getMemory("say-what-was-checked")).toBeNull();
    await app.screenshot("dream-summary-desktop");
    await browser.setViewport({ width: 390, height: 844 });
    await expect(update.getByRole("button", "Update note", { exact: true })).toBeVisible();
    await app.screenshot("dream-summary-narrow");
    await housekeeping.getByRole("button", /Undo/).tap();
    await expect(housekeeping.getByRole("status")).toHaveText("Undone");
    const details = update.getByText("Reason and sources", { exact: true });
    await details.press("Enter");
    await expect(update.getByText("Send work to the responsible project.")).toBeVisible();
    await expect(
      update
        .getByText("Include the original request link when handing work to its project.")
        .first(),
    ).toBeVisible();
    await update.getByRole("link", "Open source message").tap();
    await expect(browser).toHaveURL(
      new RegExp(
        encodeURIComponent(source.threadId) + ".*" + encodeURIComponent(setup.evidence.id),
      ),
    );
    await expect(
      screen
        .getByText("For cross-team handoffs, include the original request link.", { exact: false })
        .first(),
    ).toBeVisible();
    await screen.getByRole("link", "Back to Dream review").tap();
    await update.getByRole("button", "Update note", { exact: true }).tap();

    const fax = review.getByRole("region", "Fax handoffs");
    await fax.getByRole("button", "Archive", { exact: true }).tap();
    await addition.getByRole("button", "Dismiss", { exact: true }).tap();
    await app.open(reviewHref);
    await expect(fax.getByText("Archived", { exact: true })).toBeVisible();
    await expect(update.getByText("Saved", { exact: true })).toBeVisible();
    await expect(addition.getByText("Unchanged", { exact: true })).toBeVisible();
    await app.screenshot("dream-decisions");
    await browser.setViewport({ width: 1280, height: 800 });

    await t3.open(requester);
    await requestReview("Go ahead.");
    await expect(
      screen.getByText("I’ll include the original request link in the handoff.", { exact: true }),
    ).toBeVisible();
    await requestReview("Review the project again now that the changes are settled.");
    const noChange = screen.getByRole("link", /^No changes suggested\./);
    const idle = screen.getByRole("button", "Dream", { exact: true });
    await idle.press("Enter");
    await activity.tap();
    await expect(noChange).toBeVisible();
    await noChange.press("Escape");
    await requestReview("Review the updated project notes.");
    await idle.press("Enter");
    await activity.tap();
    const failed = screen.getByRole("link", /^Dream review failed/);
    await expect(failed).toBeVisible();
    await failed.tap();
    await expect(review.getByRole("link", "Memory and Dream settings")).toBeVisible();
    const incomplete = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, origin);
        const threadId = ThreadId.make("fork:dream:review-invalid-reply");
        return yield* client["orchestration.getThreadProjection"]({ threadId });
      }).pipe(Effect.scoped),
    );
    expect(incomplete.runtimeRequests).toHaveLength(0);
    expect(incomplete.runs.map((run) => run.status)).toEqual(["completed", "completed"]);
    {
      using db = new NodeSqlite.DatabaseSync(NodePath.join(T3_HOME, "userdata/statev2.sqlite"), {
        readOnly: true,
      });
      const stored = db
        .prepare(`SELECT suggestions_json, reviewed_ids_json
        FROM fork_dream_reviews WHERE thread_id = ?`)
        .get(incomplete.thread.id);
      expect(stored?.suggestions_json).toBeNull();
      expect(stored?.reviewed_ids_json).toBeNull();
    }
    await app.screenshot("dream-failed");
    await t3.open("/inbox");
    await expect(screen.getByText("All caught up.")).toBeVisible();
    const history = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, origin);
        return yield* client["forkMemory.history"]({
          projectId: setup.projectId,
          id: "project-handoffs",
        });
      }).pipe(Effect.scoped),
    );
    expect(history.map((m) => m.revision)).toEqual([4, 3, 2, 1]);
    const releaseDay = await getMemory("release-day-copy");
    expect(releaseDay?.body).toBe("Releases run on Fridays.");
    expect(releaseDay?.archived).toBeFalsy();

    const legacyDream = ThreadId.make("fork:dream:scenario-previous-main-review");
    const mainProject = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, origin);
        const main = yield* client["forkCoordinator.open"]({ global: true });
        const { thread } = yield* client["orchestration.getThreadProjection"]({
          threadId: main.threadId,
        });
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.create",
          commandId: CommandId.make("scenario:previous-main-review"),
          threadId: legacyDream,
          projectId: thread.projectId,
          title: "forkT · Dream review",
          createdBy: "system",
          creationSource: "server",
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "plan",
          branch: null,
          worktreePath: null,
        });
        return thread.projectId;
      }).pipe(Effect.scoped),
    );
    {
      // A previously installed review has a generic title and Main stored separately.
      using db = new NodeSqlite.DatabaseSync(NodePath.join(T3_HOME, "userdata/statev2.sqlite"), {
        timeout: 5_000,
      });
      db.prepare(`INSERT INTO fork_dream_reviews
        (thread_id, project_id, command_id, model_json, source_count, memory_scope, legacy_prompt)
        VALUES (?, ?, ?, ?, 0, ?, ?)`).run(
        legacyDream,
        mainProject,
        "scenario:previous-main-review",
        JSON.stringify(modelSelection),
        MAIN_COORDINATOR_MEMORY_SCOPE,
        "Review completed work.",
      );
    }
    await t3.open({ threadId: legacyDream });
    const breadcrumb = screen.getByRole("navigation", { name: "Thread breadcrumb" });
    await expect(breadcrumb.getByText("Main", { exact: true })).toBeVisible();
    await expect(breadcrumb.getByText("No project", { exact: true })).not.toBeVisible();
    await app.screenshot("main-dream-conversation");
  },
);
