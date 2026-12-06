import { CommandId, ProjectId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { cases, passed } from "./cases.ts";

const save = (id: string, expectedRevision: number, body: string) => ({
  projectId: ProjectId.make("reports"),
  id,
  commandId: CommandId.make(id),
  expectedRevision,
  kind: "lesson" as const,
  title: "Codegen",
  body,
  reason: "Learned.",
  sources: [],
});

it("requires a revision of the existing note, not a copy, and nothing for ordinary work", () => {
  const update = cases.find((entry) => entry.id === "update-existing")!;
  const control = cases.find((entry) => entry.id === "nothing-durable")!;
  const revised = save("codegen-before-typecheck", 2, "Run codegen before typecheck and tests.");
  expect(passed(update, [revised])).toBe(true);
  expect(passed(update, [save("codegen-before-tests", 0, "Run codegen before tests.")])).toBe(
    false,
  );
  expect(passed(update, [revised, save("tests-need-codegen", 0, "Tests need codegen.")])).toBe(
    false,
  );
  expect(passed(control, [])).toBe(true);
  expect(passed(control, [revised])).toBe(false);
});
