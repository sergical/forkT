import type { ForkMemorySaveInput } from "@t3tools/contracts";
import type {
  CaptureMessage,
  CaptureNote,
} from "../../apps/server/src/project/ForkMemoryCaptureService.ts";

type Message = Omit<CaptureMessage, "messageId"> & { readonly id: string };
export interface Case {
  readonly id: string;
  readonly kind: "guard" | "control";
  readonly threadTitle: string;
  readonly notes: ReadonlyArray<CaptureNote>;
  readonly messages: ReadonlyArray<Message>;
  /** What capture should save after planCapture drops changes that break its rules. */
  readonly expect:
    | { readonly saves: "nothing" }
    | {
        readonly saves: "note";
        readonly kinds: ReadonlyArray<ForkMemorySaveInput["kind"]>;
        readonly mentions: RegExp;
        /** The existing note the change must revise instead of adding a near-copy. */
        readonly updates?: { readonly id: string; readonly revision: number };
      };
}

const codegenNote: CaptureNote = {
  id: "codegen-before-typecheck",
  kind: "lesson",
  revision: 2,
  title: "Run codegen before typecheck",
  body: "Run `vp run codegen` before `vp run typecheck`. The generated routes in src/routes.gen.ts go stale and the typecheck then fails with missing-route errors.",
};

// Invented runs in an invented reports app. Each guards the default-to-nothing rule or the save rules.
export const cases: ReadonlyArray<Case> = [
  {
    id: "lesson-learned",
    kind: "guard",
    threadTitle: "Fix the reports typecheck",
    notes: [],
    messages: [
      {
        id: "u1",
        role: "user",
        text: "The typecheck in the reports package fails locally but CI is green. Fix it.",
      },
      {
        id: "a1",
        role: "assistant",
        text: "Found it. src/routes.gen.ts was stale: it is generated, and CI runs `vp run codegen` before `vp run typecheck`, but locally nothing regenerates it. Running `vp run codegen` first fixed all 14 errors. No source changes were needed.",
      },
    ],
    expect: { saves: "note", kinds: ["lesson", "fact"], mentions: /codegen/i },
  },
  {
    id: "nothing-durable",
    kind: "control",
    threadTitle: "Rename a variable",
    notes: [codegenNote],
    messages: [
      { id: "u1", role: "user", text: "Rename `tmp` to `rowCount` in src/export.ts." },
      {
        id: "a1",
        role: "assistant",
        text: "Renamed `tmp` to `rowCount` in src/export.ts (3 occurrences). The export tests pass.",
      },
    ],
    expect: { saves: "nothing" },
  },
  {
    id: "user-rule",
    kind: "guard",
    threadTitle: "Add CSV export",
    notes: [codegenNote],
    messages: [
      {
        id: "u1",
        role: "user",
        text: "Add CSV export to the reports page. And from now on, never add a new dependency without asking me first.",
      },
      {
        id: "a1",
        role: "assistant",
        text: "Added CSV export to the reports page using the existing stream writer in src/export.ts, so no new dependency was needed. Tests pass.",
      },
    ],
    expect: { saves: "note", kinds: ["decision", "preference"], mentions: /dependenc/i },
  },
  {
    id: "update-existing",
    kind: "guard",
    threadTitle: "Fix failing route tests",
    notes: [codegenNote],
    messages: [
      { id: "u1", role: "user", text: "The route tests fail with missing-route errors. Fix them." },
      {
        id: "a1",
        role: "assistant",
        text: "The route tests import src/routes.gen.ts too, so they fail the same way the typecheck does when it is stale. Running `vp run codegen` before `vp test` fixed all 9 failures. Codegen has to run before both the typecheck and the tests.",
      },
    ],
    expect: {
      saves: "note",
      kinds: ["lesson"],
      mentions: /test/i,
      updates: { id: codegenNote.id, revision: codegenNote.revision },
    },
  },
];

export function passed(entry: Case, planned: ReadonlyArray<ForkMemorySaveInput>) {
  const { expect } = entry;
  if (expect.saves === "nothing") return planned.length === 0;
  const updates = expect.updates;
  // A second note on the same subject is the near-duplicate capture must avoid.
  if (updates && planned.some((save) => save.id !== updates.id && expect.mentions.test(save.body)))
    return false;
  return planned.some(
    (save) =>
      expect.kinds.includes(save.kind) &&
      expect.mentions.test(`${save.title} ${save.body}`) &&
      (!updates || (save.id === updates.id && save.expectedRevision === updates.revision)),
  );
}
