import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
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

it("leaves corrections for Dream review and saves nothing for ordinary work", () => {
  const correction = cases.find((entry) => entry.id === "defer-existing-note")!;
  const control = cases.find((entry) => entry.id === "nothing-durable")!;
  const revised = save("codegen-before-typecheck", 2, "Run codegen before typecheck and tests.");
  const duplicate = save("codegen-before-tests", 0, "Run codegen before tests.");
  expect(passed(correction, [])).toBe(true);
  expect(passed(correction, [revised])).toBe(false);
  expect(passed(correction, [duplicate])).toBe(false);
  expect(passed(control, [])).toBe(true);
  expect(passed(control, [revised])).toBe(false);
});
