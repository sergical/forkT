import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";

import { seededRandom } from "../../testkit/SeededRandom.ts";
import { assessProjectReport, projectReportSchema } from "./projectHandoffOutcomes.ts";

const RUNS = 200;
const proofs = ["edit", "check", "answer"] as const;
const answers = ["missing", "blank", "done", "blocked", "incomplete"] as const;
const evidence = ["", "vp test run src/a.test.ts", "see worker thread", "screenshot of /settings"];
const submittedAt = "2026-12-22T10:00:00.000Z";

it("reopens a project report only for a missing result or an edit to an unchanged file", () => {
  const random = seededRandom(20261222);
  for (let run = 0; run < RUNS; run++) {
    const outcomes = Array.from({ length: 1 + random.int(5) }, (_, index) => ({
      title: `Outcome ${index + 1} of request ${run}`,
      proof: random.pick(proofs),
    }));
    const schema = projectReportSchema({
      projectId: ProjectId.make("project"),
      task: "Do the work.",
      title: "Request",
      taskType: "build",
      outcomes,
    });
    const changed = new Set(["src/changed.ts"]);
    const first: Record<string, Record<string, string>> = {};
    const latest: Record<string, Record<string, string>> = {};
    const reopened: string[] = [];
    let allDone = true;
    let anyBlocked = false;
    let anyUnfinished = false;
    for (const [index, { proof }] of outcomes.entries()) {
      const key = proof + (index + 1);
      const answer = random.pick(answers);
      const fileChanged = random.chance(0.6);
      const unchangedEdit = answer === "done" && proof === "edit" && !fileChanged;
      if (answer === "missing" || answer === "blank" || unchangedEdit) reopened.push(key);
      if (answer !== "done") allDone = false;
      if (answer === "blocked") anyBlocked = true;
      if (answer === "incomplete") anyUnfinished = true;
      if (answer === "missing") continue;
      const row: Record<string, string> = {
        status: answer === "blank" ? "done" : answer,
        result: answer === "blank" ? "  " : `Result for ${key}`,
        evidence: random.pick(evidence),
      };
      if (proof === "edit") {
        row.file = fileChanged ? "src/changed.ts" : random.pick(["", "src/other.ts"]);
      }
      // The evidence check keeps an answer from the first report unless it is resubmitted.
      (random.chance(0.3) ? first : latest)[key] = row;
    }
    const hasFirst = Object.keys(first).length > 0 || random.chance(0.5);
    const report = assessProjectReport(
      schema,
      { value: latest, submittedAt },
      changed,
      hasFirst ? { value: first, submittedAt } : undefined,
    );
    const context = `run ${run}: ${JSON.stringify({ first, latest })}`;
    assert.deepStrictEqual(Object.keys(report?.gaps ?? {}), reopened, context);
    assert.strictEqual(report?.complete, allDone && reopened.length === 0, context);
    assert.strictEqual(
      report?.summary,
      reopened.length > 0 || anyUnfinished
        ? "Project handoff incomplete"
        : anyBlocked
          ? "Project handoff blocked"
          : "Project handoff completed",
      context,
    );
    for (const { title } of outcomes) assert.include(report?.detail, title, context);
  }
});
