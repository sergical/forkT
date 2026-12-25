import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
// oxlint-disable effecttsgo/node-builtin-import -- This offline eval reads fixtures and reports results through the Node CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";
import { MemoryCaptureOutput } from "../../packages/provider-core/src/server/textGenerationOperations.ts";
import { toJsonSchemaObject } from "../../packages/provider-core/src/server/textGenerationUtils.ts";
import {
  buildCapturePrompt,
  planCapture,
} from "../../apps/server/src/project/ForkMemoryCaptureService.ts";
import { cases, passed } from "./cases.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    baseline: { type: "string" },
    model: { type: "string", default: "gpt-6-luna" },
    samples: { type: "string", default: "3" },
    case: { type: "string", multiple: true },
  },
});
if (!values.out) throw new Error("Pass --out <directory>.");
const samples = Number(values.samples);
if (!Number.isInteger(samples) || samples < 1)
  throw new Error("--samples must be a positive integer.");
const selected = cases.filter((entry) => !values.case || values.case.includes(entry.id));
if (!selected.length) throw new Error("No matching capture cases.");
const out = NodePath.resolve(values.out);
NodeFS.mkdirSync(out, { recursive: true });
const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "forkt-capture-"));
const schema = NodePath.join(scratch, "output.json");
NodeFS.writeFileSync(schema, JSON.stringify(toJsonSchemaObject(MemoryCaptureOutput)));
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(MemoryCaptureOutput));

type Row = {
  id: string;
  sample: number;
  model: string;
  proposed: (typeof MemoryCaptureOutput.Type)["changes"];
  saved: ReturnType<typeof planCapture>;
  passed: boolean;
};
const rows: Array<Row> = [];
try {
  for (const entry of selected) {
    const messages = entry.messages.map(({ id, ...message }) => ({
      ...message,
      messageId: MessageId.make(id),
    }));
    const prompt = buildCapturePrompt({
      projectTitle: "Reports",
      threadTitle: entry.threadTitle,
      messages,
      notes: entry.notes,
      pending: entry.pending ?? [],
    });
    for (let sample = 1; sample <= samples; sample++) {
      const last = NodePath.join(scratch, "last.json");
      NodeChildProcess.execFileSync(
        "codex",
        [
          "exec",
          "--ignore-user-config",
          "--ephemeral",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "--disable",
          "shell_tool",
          "--model",
          values.model,
          "-c",
          'model_reasoning_effort="low"',
          "--output-schema",
          schema,
          "-o",
          last,
          "-",
        ],
        { cwd: scratch, input: prompt, stdio: ["pipe", "ignore", "pipe"], timeout: 180_000 },
      );
      const proposed = decode(NodeFS.readFileSync(last, "utf8")).changes;
      const saved = planCapture({
        projectId: ProjectId.make("reports"),
        runId: `${entry.id}-${sample}`,
        threadId: ThreadId.make(entry.id),
        changes: proposed,
        messages,
        notes: entry.notes,
        pending: entry.pending ?? [],
      });
      const ok = passed(entry, saved);
      rows.push({ id: entry.id, sample, model: values.model, proposed, saved, passed: ok });
      NodeFS.writeFileSync(NodePath.join(out, "results.json"), JSON.stringify(rows, null, 2));
      process.stdout.write(
        `${entry.id} #${sample} ${ok ? "PASS" : "MISS"} proposed ${proposed.length}, saved ${
          saved.map((save) => `${save.kind}:${save.id}@${save.expectedRevision}`).join(", ") ||
          "nothing"
        }\n`,
      );
    }
  }
  const before: Array<Row> | undefined = values.baseline
    ? JSON.parse(NodeFS.readFileSync(NodePath.join(values.baseline, "results.json"), "utf8"))
    : undefined;
  const summary = selected.map((entry) => {
    const trials = rows.filter((row) => row.id === entry.id);
    const old = before?.filter((row) => row.id === entry.id && row.model === values.model);
    if (old && old.length !== trials.length)
      throw new Error(`Baseline model or sample count differs for ${entry.id}.`);
    const score = (runs: ReadonlyArray<Row>) =>
      `${runs.filter((row) => passed(entry, row.saved)).length}/${runs.length}`;
    return `${entry.id} (${entry.kind}): ${old ? score(old) + " → " : ""}${score(trials)} passed`;
  });
  summary.push(
    `${values.model}: ${rows.length} model calls. The local CLI does not report a dollar cost.`,
  );
  const report = summary.join("\n") + "\n";
  process.stdout.write(report);
  NodeFS.writeFileSync(NodePath.join(out, "summary.txt"), report);
} finally {
  NodeFS.rmSync(scratch, { recursive: true, force: true });
}
