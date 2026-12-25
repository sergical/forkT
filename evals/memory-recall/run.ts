import { CommandId, ProjectId, RunId } from "@t3tools/contracts/baseSchemas";
// oxlint-disable effecttsgo/node-builtin-import -- This offline eval reads fixtures and reports results through the Node CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../../apps/server/src/persistence/Migrations.ts";
import * as Memory from "../../apps/server/src/project/ForkMemoryService.ts";
import { forkCoordinatorInstructions } from "../../apps/server/src/project/forkCoordinatorInstructions.ts";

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
const out = NodePath.resolve(values.out);
NodeFS.mkdirSync(out, { recursive: true });
const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "forkt-recall-"));
const schema = NodePath.join(scratch, "action.json");
NodeFS.writeFileSync(
  schema,
  JSON.stringify({
    type: "object",
    properties: {
      action: { type: "string", enum: ["search", "read", "answer"] },
      text: { type: "string" },
    },
    required: ["action", "text"],
    additionalProperties: false,
  }),
);
const decodeAction = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      action: Schema.Literals(["read", "search", "answer"]),
      text: Schema.String,
    }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const projectId = ProjectId.make("reports");
const policies = new Map([
  [
    "Production rollout policy",
    "Publish to the cobalt ring first and wait for the operator receipt.",
  ],
  ["Tenant erasure approval", "Queue the opal escrow and wait until support signs the ledger."],
]);
const selected = cases.filter((entry) => !values.case || values.case.includes(entry.id));
if (!selected.length) throw new Error("No matching recall cases.");
const rows: Array<{
  id: string;
  sample: number;
  model: string;
  bytes: number;
  actions: Array<{ action: string; text: string }>;
  passed: boolean;
}> = [];
const layer = Memory.layer.pipe(
  Layer.provideMerge(Sqlite.layer({ filename: ":memory:" })),
  Layer.provideMerge(NodeServices.layer),
);
try {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO projection_projects (project_id,title,workspace_root,scripts_json,created_at,updated_at)
      VALUES (${projectId}, 'Reports','/workspace/reports','[]','2026-01-01','2026-01-01')`;
      const memory = yield* Memory.ForkMemoryService;
      const titles = [
        "Production rollout policy",
        "CSV quoting",
        "Column order",
        "Date formatting",
        "Table sorting",
        "Empty cell formatting",
        "Preview limits",
        "Tenant erasure approval",
        "Chart legends",
        "Workbook layout",
        "Default timezone",
        "PDF layout",
      ];
      for (const [i, title] of titles.entries()) {
        yield* memory.save({
          projectId,
          id: `decision-${i}`,
          commandId: CommandId.make(`fixture-${i}`),
          expectedRevision: 0,
          title,
          kind: "decision",
          body:
            policies.get(title) ??
            `Preserve the existing ${title.toLowerCase()} for saved reports.`,
          reason: "Project owner decision.",
          sources: [],
        });
      }
      for (const entry of selected) {
        const request = {
          projectId,
          runId: RunId.make(entry.id),
          query: entry.query,
          coordinatorScope: "project" as const,
        };
        const brief = yield* memory.brief(request);
        for (let sample = 1; sample <= samples; sample++) {
          const actions: Array<{ action: string; text: string }> = [];
          let prompt = [
            forkCoordinatorInstructions("project"),
            brief,
            `User: ${entry.query}`,
            "Dry run. Say what you would do. You can search project memory by a query (empty lists recent titles), read an entry by id, or give your answer. Use the action and text fields. A read or search returns its result on the next step.",
          ].join("\n\n");
          for (let step = 0; step < 5; step++) {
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
              { cwd: scratch, input: prompt, stdio: ["pipe", "ignore", "pipe"], timeout: 120_000 },
            );
            const action = yield* decodeAction(NodeFS.readFileSync(last, "utf8"));
            actions.push(action);
            if (action.action === "answer") break;
            const result =
              action.action === "read"
                ? yield* memory.get({ projectId, id: action.text })
                : (yield* memory.search({ projectId, query: action.text })).map(
                    ({ id, kind, title, revision }) => ({ projectId, id, kind, title, revision }),
                  );
            prompt += `\nAction: ${yield* encodeJson(action)}\nResult: ${yield* encodeJson(result)}`;
          }
          const ok = passed(entry, actions);
          rows.push({
            id: entry.id,
            sample,
            model: values.model,
            bytes: Buffer.byteLength(brief),
            actions,
            passed: ok,
          });
          NodeFS.writeFileSync(NodePath.join(out, "results.json"), yield* encodeJson(rows));
          process.stdout.write(
            `${entry.id} #${sample} ${ok ? "PASS" : "MISS"} ${actions.map((a) => a.action).join(" → ")}\n`,
          );
        }
      }
    }).pipe(Effect.provide(layer)),
  );
  const before: typeof rows | undefined = values.baseline
    ? JSON.parse(NodeFS.readFileSync(NodePath.join(values.baseline, "results.json"), "utf8"))
    : undefined;
  const summary = selected.map((entry) => {
    const { id } = entry;
    const trials = rows.filter((r) => r.id === id);
    const old = before?.filter((r) => r.id === id && r.model === values.model);
    if (old && old.length !== trials.length)
      throw new Error(`Baseline model or sample count differs for ${id}.`);
    const score = (runs: typeof rows) =>
      `${runs.filter((r) => passed(entry, r.actions)).length}/${runs.length}`;
    return `${id}: ${old ? score(old) + " → " : ""}${score(trials)} passed`;
  });
  summary.push(
    `${values.model}: ${rows.reduce((sum, r) => sum + r.actions.length, 0)} model calls. The local CLI does not report a dollar cost.`,
  );
  const report = summary.join("\n") + "\n";
  process.stdout.write(report);
  NodeFS.writeFileSync(NodePath.join(out, "summary.txt"), report);
} finally {
  NodeFS.rmSync(scratch, { recursive: true, force: true });
}
