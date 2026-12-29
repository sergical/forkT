import { type OrchestratorMcpProjectHandoffInput } from "@t3tools/contracts/orchestratorMcp";
import { type OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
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
      proof:
        input.taskType === "build" || input.taskType === "quick"
          ? "edit"
          : input.taskType === "review"
            ? "check"
            : "answer",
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
      "Submit only after workers finish. For done put findings in result and, in evidence, the command, file, page or worker thread that shows it. For edit include the changed file path. For blocked name the external obstacle and what would unblock it. For unfinished work use incomplete. Leave unavailable evidence or file empty.",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

const isRequirements = Schema.is(
  Schema.Record(Schema.String, Schema.Struct({ description: Schema.String })),
);

/** Whether a handoff asked for file changes, from the report its run owes. */
export const expectsProjectEdits = (schema: OrchestrationV2Run["outputSchema"]) => {
  const requirements: unknown = schema?.properties;
  return (
    isRequirements(requirements) && Object.keys(requirements).some((key) => key.startsWith("edit"))
  );
};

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

/**
 * Reopens a report only for what the server knows for certain: a result that never came, and an
 * edit that names no file that changed. A command string cannot prove an answer or a check.
 */
export function assessProjectReport(
  schema: NonNullable<OrchestrationV2Run["outputSchema"]>,
  output: OrchestrationV2Run["output"],
  changedFiles: ReadonlySet<string>,
  previous?: OrchestrationV2Run["output"],
) {
  const requirements: unknown = schema.properties;
  if (!isRequirements(requirements)) return;
  const initial: unknown = previous?.value;
  const latest: unknown = output?.value;
  const prior = isReport(initial) ? initial : undefined;
  const submitted = isReport(latest) ? latest : undefined;
  const gaps: Record<string, Schema.Json> = {};
  const rows = Object.entries(requirements).map(([key, { description: label }]) => {
    const item = submitted?.[key] ?? prior?.[key];
    const result = item?.result.trim();
    if (!item || !result) {
      gaps[key] = requirements[key]!;
      return { label, status: "incomplete", detail: "No result submitted." };
    }
    if (item.status !== "done") return { label, status: item.status, detail: result };
    const file = item.file?.trim();
    if (key.startsWith("edit") && (!file || !changedFiles.has(file))) {
      gaps[key] = requirements[key]!;
      return {
        label,
        status: "unverified",
        detail: "No matching file change. Project claim: " + result,
      };
    }
    return {
      label,
      status: "reported",
      detail: [result, file, item.evidence.trim()].filter(Boolean).join(" · "),
    };
  });
  const blocked = rows.some(({ status }) => status === "blocked");
  const incomplete = rows.some(({ status }) => status === "incomplete" || status === "unverified");
  return {
    gaps,
    complete: !blocked && !incomplete,
    summary: incomplete
      ? "Project handoff incomplete"
      : blocked
        ? "Project handoff blocked"
        : "Project handoff completed",
    detail: rows
      .map(({ label, status, detail }) => label + " [" + status + "] " + detail)
      .join("\n\n"),
  };
}
