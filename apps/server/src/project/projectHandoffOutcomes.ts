import type {
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestratorMcpProjectHandoffInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const title = "Project handoff outcomes";
export const correctionTitle = "Project handoff evidence check";
export const isProjectEvidenceCheck = (run: OrchestrationV2Run) =>
  run.projectHandoffModeBound !== undefined && run.outputSchema?.title === correctionTitle;
export const isProjectReport = (schema: OrchestrationV2Run["outputSchema"]) =>
  schema?.title === title || schema?.title === correctionTitle;

export function projectReportSchema(input: OrchestratorMcpProjectHandoffInput) {
  const outcomes = input.outcomes ?? [
    {
      title: input.title,
      proof: input.taskType === "build" ? "edit" : input.taskType === "review" ? "check" : "answer",
    },
  ];
  const properties: Record<string, Schema.Json> = {};
  for (const [index, outcome] of outcomes.entries()) {
    const edit = outcome.proof === "edit";
    properties[outcome.proof + (index + 1)] = {
      type: "object",
      description: outcome.title,
      properties: {
        status: { type: "string", enum: ["done", "blocked", "incomplete"] },
        result: { type: "string", minLength: 1, maxLength: 2000 },
        evidence: { type: "string", maxLength: 1000 },
        ...(edit ? { file: { type: "string", maxLength: 512 } } : {}),
      },
      required: edit ? ["status", "result", "evidence", "file"] : ["status", "result", "evidence"],
      additionalProperties: false,
    };
  }
  return {
    type: "object",
    title,
    description:
      "Submit only after workers finish. For done put findings in result. Put ONLY the exact successful verification command in evidence, without commentary, quotes or output. For edit include the changed file path. For check or answer you may instead cite an inspected file path, viewed image path or browser URL. For answer you may quote a finished worker verbatim. For blocked name the external obstacle and what would unblock it. For unfinished work use incomplete. Leave unavailable evidence or file empty.",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

const isReport = Schema.is(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      status: Schema.Literals(["done", "blocked", "incomplete"]),
      result: Schema.String,
      evidence: Schema.String,
      file: Schema.optional(Schema.String),
    }),
  ),
);
const isRequirements = Schema.is(
  Schema.Record(Schema.String, Schema.Struct({ description: Schema.String })),
);

export function assessProjectReport(
  schema: NonNullable<OrchestrationV2Run["outputSchema"]>,
  output: OrchestrationV2Run["output"],
  workers: ReadonlyArray<OrchestrationV2Subagent>,
  proof: {
    readonly commands: ReadonlySet<string>;
    readonly files: ReadonlySet<string>;
    readonly inspected: ReadonlySet<string>;
  },
  previous?: OrchestrationV2Run["output"],
) {
  const requirements: unknown = schema.properties;
  if (!isRequirements(requirements)) return;
  const initial: unknown = previous?.value;
  const latest: unknown = output?.value;
  const prior = isReport(initial) ? initial : undefined;
  const submitted = isReport(latest) ? latest : undefined;
  const gaps: Record<string, Schema.Json> = {};
  const rows = Object.entries(requirements).map(([key, { description }]) => {
    const item = submitted?.[key] ?? prior?.[key];
    const label = description;
    const result = item?.result.trim();
    if (!item || !result || item.status === "incomplete") {
      gaps[key] = requirements[key]!;
      return { label, status: "incomplete", detail: result || "No result submitted." };
    }
    if (item.status !== "done") return { label, status: item.status, detail: result };
    const evidence = item.evidence.trim();
    const file = item.file?.trim();
    const worker =
      key.startsWith("answer") &&
      evidence.length > 0 &&
      workers.some((task) => task.status === "completed" && task.result?.includes(evidence));
    const edit = key.startsWith("edit");
    const exact = evidence.match(/^`([^`]+)`/)?.[1] ?? evidence.split(/ [–—] /, 1)[0]!.trim();
    const checked = proof.commands.has(evidence) || proof.commands.has(exact);
    const missing =
      edit && (!file || !proof.files.has(file))
        ? "No matching file change."
        : !worker && !checked && (edit || !proof.inspected.has(evidence))
          ? "No matching successful check, inspection or worker answer."
          : null;
    if (missing) gaps[key] = requirements[key]!;
    return missing
      ? { label, status: "unverified", detail: missing + " Project claim: " + result }
      : { label, status: "reported", detail: [result, file, evidence].filter(Boolean).join(" · ") };
  });
  const blocked = rows.some(({ status }) => status === "blocked");
  const missingWorker = !blocked && !workers.some((task) => task.status === "completed");
  const incomplete = Object.keys(gaps).length > 0 || missingWorker;
  return {
    gaps,
    complete: !blocked && !incomplete,
    summary: incomplete
      ? "Project handoff incomplete"
      : blocked
        ? "Project handoff blocked"
        : "Project handoff completed",
    detail: [
      ...rows.map(({ label, status, detail }) => label + " [" + status + "] " + detail),
      ...(missingWorker ? ["No project worker completed this handoff."] : []),
    ].join("\n\n"),
  };
}
