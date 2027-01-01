import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A saved memory opens from the command palette over a half-written note, which stays",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await t3.open("/settings/memories");

    await screen.getByRole("button", "New note").tap();
    await screen.getByRole("textbox", "Title").fill("Ship on Fridays");
    await screen.getByRole("textbox", "What to remember").fill("Releases go out on Fridays.");
    await screen.getByRole("button", "Save memory").tap();
    await expect(screen.getByText("Edit memory")).toBeVisible();
    await expect(screen.getByRole("link", /Ship on Fridays/)).toBeVisible();

    await screen.getByRole("button", "New note").tap();
    await screen.getByRole("textbox", "Title").fill("Unfinished");
    await browser.keyboard.press("ControlOrMeta+k");
    await expect(screen.getByRole("dialog", "Command palette")).toBeVisible();
    await browser.keyboard.type("Ship on Fridays");
    await screen.getByRole("option", /Ship on Fridays/).tap();
    await app.screenshot("memory-from-palette");
    await expect(screen.getByRole("textbox", "Title")).toHaveValue("Ship on Fridays");
    await screen.getByRole("button", "New note").tap();
    await expect(screen.getByRole("textbox", "Title")).toHaveValue("Unfinished");
  },
);
