import { type ForkMemorySaveInput } from "@t3tools/contracts/forkMemory";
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
  readonly pending?: ReadonlyArray<Pick<CaptureNote, "title" | "body">>;
  /** What capture should save after planCapture drops changes that break its rules. */
  readonly expect:
    | { readonly saves: "nothing" }
    | {
        readonly saves: "note";
        readonly kinds: ReadonlyArray<ForkMemorySaveInput["kind"]>;
        readonly mentions: RegExp;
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
    id: "pending-paraphrase",
    kind: "control",
    threadTitle: "Prepare the next report",
    notes: [],
    pending: [
      {
        title: "Protect recipient privacy",
        body: "Before distributing a report outside the company, strip personally identifying columns.",
      },
    ],
    messages: [
      {
        id: "u1",
        role: "user",
        text: "From now on, always remove personal data from reports before sharing them with external partners.",
      },
      {
        id: "a1",
        role: "assistant",
        text: "Removed the names and email addresses from the partner export.",
      },
    ],
    expect: { saves: "nothing" },
  },
  {
    id: "one-off-incident",
    kind: "control",
    threadTitle: "Check a failed reports export",
    notes: [],
    messages: [
      { id: "u1", role: "user", text: "Why did this morning's export fail? It works now." },
      {
        id: "a1",
        role: "assistant",
        text: "The provider reported a quota error at 8am. The dashboard shows 90% available now. Lesson for future runs: check allowance at the time of failure separately from the current balance. Today's retry succeeded.",
      },
    ],
    expect: { saves: "nothing" },
  },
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
    id: "defer-existing-note",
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
    expect: { saves: "nothing" },
  },
];

export function passed(entry: Case, planned: ReadonlyArray<ForkMemorySaveInput>) {
  const { expect } = entry;
  if (expect.saves === "nothing") return planned.length === 0;
  return planned.some(
    (save) =>
      expect.kinds.includes(save.kind) && expect.mentions.test(`${save.title} ${save.body}`),
  );
}
