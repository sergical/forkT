/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { environmentId, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Going back once after repeated Home clicks returns to the thread",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "First work", messages: ["First start"] });
    const origin = app.baseUrl ?? "";
    const main = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, origin);
        return yield* client["forkCoordinator.open"]({ global: true });
      }).pipe(Effect.scoped),
    );
    const environment = await runPromise(environmentId(origin));
    await t3.open(thread);
    await screen.getByText("First start", { exact: true }).waitFor({ timeout: 60_000 });
    const threadPath = await browser.evaluate(() => location.pathname);

    // forkT's home is Main's thread, where upstream's is a new draft.
    const home = screen.getByRole("link", "Home", { exact: true });
    const mainUrl = new RegExp(`/${environment}/${encodeURIComponent(main.threadId)}$`);
    for (let click = 0; click < 4; click++) {
      await home.click();
      await expect(browser).toHaveURL(mainUrl);
    }

    await browser.back();
    await app.screenshot("after-one-back");
    await expect.poll(() => browser.evaluate(() => location.pathname)).toBe(threadPath);
  },
);
