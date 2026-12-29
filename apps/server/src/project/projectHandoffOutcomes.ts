import { type OrchestratorMcpProjectHandoffInput } from "@t3tools/contracts/orchestratorMcp";
import { type OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { graphemePrefix } from "@t3tools/shared/graphemes";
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

const LINK = /\[[^\]]*\]\([^)]*\)|<[^>\s]+>|https?:\/\/\S+/g;

function cutLine(line: string, limit: number) {
  if (line.length <= limit) return line;
  return graphemePrefix(line, limit - 1).trimEnd() + "…";
}

/**
 * A model writes the label and the server the status after it. Without square brackets in the
 * label, the first `[status]` in a row is always the server's.
 */
export const digestLabel = (label: string, limit: number) =>
  cutLine(label.replace(/\s+/g, " ").trim().replaceAll("[", "(").replaceAll("]", ")"), limit);

/** One line for Main and its return row. A link at the cut stays whole, so it still opens. */
export function digestLine(text: string, limit: number) {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= limit) return line;
  for (const link of line.slice(0, limit + 1000).matchAll(LINK)) {
    const end = link.index + link[0].length;
    if (link.index < limit && end > limit) {
      return line.slice(0, end) + (end < line.length ? " …" : "");
    }
  }
  return cutLine(line, limit);
}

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
      const detail = "No result submitted.";
      return { label, status: "incomplete", detail, digest: detail };
    }
    const evidence = item.evidence.trim();
    const evidenceNote = evidence ? " · Project evidence: " + digestLine(evidence, 160) : "";
    if (item.status !== "done") {
      const digest = digestLine(result, item.status === "blocked" ? 2000 : 400) + evidenceNote;
      return {
        label,
        status: item.status,
        detail: result,
        digest:
          prior?.[key]?.status === "done" ? "Conflicting: first reported done. " + digest : digest,
      };
    }
    const file = item.file?.trim();
    if (key.startsWith("edit") && (!file || !changedFiles.has(file))) {
      gaps[key] = requirements[key]!;
      return {
        label,
        status: "unverified",
        detail: "No matching file change. Project claim: " + result,
        digest: "No matching file change. Project claim: " + digestLine(result, 240) + evidenceNote,
      };
    }
    return {
      label,
      status: "done",
      detail: [result, file, evidence].filter(Boolean).join(" · "),
      digest:
        digestLine(result, 240) +
        (key.startsWith("edit") ? " · File changed: " + file : "") +
        (evidenceNote || " · No evidence given"),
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
    // Open work first, so a cut excerpt loses finished rows before a blocker.
    digest: rows
      .toSorted((a, b) => Number(a.status === "done") - Number(b.status === "done"))
      .map(({ label, status, digest }) => `- ${digestLabel(label, 200)} [${status}] ${digest}`)
      .join("\n"),
  };
}
