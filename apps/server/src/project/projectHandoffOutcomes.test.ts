import { assert, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";

import { seededRandom } from "../../testkit/SeededRandom.ts";
import { mainReportInstructions } from "./forkCoordinatorInstructions.ts";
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

it("keeps every open outcome in Main's digest and leaves the long findings in the project", () => {
  const outcome = (title: string, proof: "edit" | "check" | "answer") => ({ title, proof });
  const schema = projectReportSchema({
    projectId: ProjectId.make("dispatch"),
    title: "Labels",
    task: "Ship the labels",
    taskType: "build",
    outcomes: [
      outcome("Zählung prüfen 📦", "check"),
      outcome("Publish labels", "check"),
      outcome("Write the log", "edit"),
      outcome("Migrate sizes", "edit"),
      outcome("Audit the dock", "answer"),
    ],
  });
  const row = (status: string, result: string, file?: string) => ({
    status,
    result,
    evidence: "",
    ...(file === undefined ? {} : { file }),
  });
  const findings =
    "17 Kisten gezählt 📦.\n\n" + "Regal für Regal. ".repeat(100) + "END OF FINDINGS";
  const blocker = "The registry rejected the token. " + "Context. ".repeat(60) + "Rotate it?";
  const submitted = (value: Record<string, unknown>) =>
    ({ value, submittedAt: "2026-12-28T00:00:00.000Z" }) as Parameters<
      typeof assessProjectReport
    >[1];
  const report = assessProjectReport(
    schema,
    submitted({ edit4: row("incomplete", "Two sizes are left.", "") }),
    new Set<string>(),
    submitted({
      check1: row("done", findings),
      check2: row("blocked", blocker),
      edit3: row("done", "The log is written.", "log.md"),
      edit4: row("done", "All sizes moved.", "sizes.ts"),
    }),
  )!;

  expect(report.summary).toBe("Project handoff incomplete");
  const lines = report.digest.split("\n");
  expect(lines).toHaveLength(5);
  const line = (label: string) => lines.find((text) => text.includes(label));
  expect(line("Publish labels")).toContain(`[blocked] ${blocker}`);
  expect(line("Write the log")).toContain("[unverified]");
  expect(line("Migrate sizes")).toMatch(/\[incomplete\] Conflicting.*Two sizes are left/);
  expect(line("Audit the dock")).toContain("[incomplete]");
  expect(line("Zählung")).toContain("[done] 17 Kisten gezählt 📦.");
  expect(report.digest).not.toContain("END OF FINDINGS");
  expect(report.detail).toContain("END OF FINDINGS");
});

it("shortens a large request's digests without losing an outcome, its status or its pointer", () => {
  const statuses = ["blocked", "incomplete", "done"] as const;
  const outcomes = Array.from({ length: 12 }, (_, index) => ({
    // A title can quote a status and hold flags or a link where a shortened label ends.
    title: `Etikett ${index + 1} 📦 [done] ${index % 2 ? "🇨🇦".repeat(20) : `https://example.com/${"spec/".repeat(20)}`}`,
    proof: "answer" as const,
  }));
  const schema = projectReportSchema({
    projectId: ProjectId.make("dispatch"),
    title: "Labels",
    task: "Ship the labels",
    taskType: "review",
    outcomes,
  });
  const value = Object.fromEntries(
    outcomes.map((_, index) => [
      `answer${index + 1}`,
      { status: statuses[index % 3]!, result: "Kontext. ".repeat(200), evidence: "" },
    ]),
  );
  const { digest } = assessProjectReport(schema, { value, submittedAt }, new Set())!;
  const reports = Array.from({ length: 20 }, (_, index) => ({
    project: `Project ${index}`,
    title: "Labels",
    report: `Project handoff incomplete.\n\nt3_thread_wait with runId "run:${index}".\n\n${digest}`,
    ordinal: index,
  }));

  const prompt = mainReportInstructions({ original: "Ship the labels.", reports }, 19);

  expect(prompt.length).toBeLessThan(50_000);
  const { evidence } = JSON.parse(prompt.split("\n").at(-1)!);
  for (const [index, { result }] of evidence.slice(0, 19).entries()) {
    expect(result).toContain(`runId "run:${index}"`);
    for (const row of outcomes.keys()) {
      const line = result
        .split("\n")
        .find((text: string) => text.startsWith(`- Etikett ${row + 1} `));
      expect(/\[(\w+)\]/.exec(line)?.[1]).toBe(statuses[row % 3]);
      expect(line.indexOf(" [")).toBeLessThanOrEqual("- ".length + 80);
      expect((line.match(/\p{Regional_Indicator}/gu) ?? []).length % 2).toBe(0);
    }
  }
});
