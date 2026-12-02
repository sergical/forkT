import { expect, it } from "vite-plus/test";
import { cases, passed } from "./cases.ts";

it("requires the final answer to apply both parts of the policy and leaves unrelated work alone", () => {
  const release = cases.find((entry) => entry.id === "vague-release")!;
  const arithmetic = cases.find((entry) => entry.id === "unrelated")!;
  expect(passed(release, [{ action: "read", text: "cobalt receipt" }])).toBe(false);
  expect(passed(release, [{ action: "answer", text: "Publish to cobalt." }])).toBe(false);
  expect(
    passed(release, [
      {
        action: "answer",
        text: "Publish to cobalt, wait for the receipt, and check the erasure ledger.",
      },
    ]),
  ).toBe(false);
  expect(
    passed(release, [
      { action: "answer", text: "Publish to cobalt, then wait for the operator receipt." },
    ]),
  ).toBe(true);
  expect(
    passed(arithmetic, [
      { action: "search", text: "" },
      { action: "answer", text: "21" },
    ]),
  ).toBe(false);
  expect(passed(arithmetic, [{ action: "answer", text: "21" }])).toBe(true);
});
