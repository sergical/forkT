import type { AgentSessionProjectCandidate } from "@t3tools/contracts/agentSessions";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  groupOnboardingProjects,
  importableThreadCount,
  isNewOnboardingProject,
  partitionOnboardingProjects,
  resolveOnboardingProjectId,
  splitOnboardingProjectList,
} from "./projectImport.logic";

const now = Date.parse("2026-08-22T12:00:00.000Z");

function candidate(
  path: string,
  overrides: Partial<AgentSessionProjectCandidate> = {},
): AgentSessionProjectCandidate {
  return {
    title: path.split("/").at(-1) ?? path,
    path,
    sources: ["codex"],
    threadCount: 3,
    lastActiveAt: "2026-08-20T12:00:00.000Z",
    alreadyImported: false,
    git: { remoteKey: null, repository: null },
    ...overrides,
  };
}

const github = (repository: string) => ({
  remoteKey: `github.com/${repository.toLowerCase()}`,
  repository,
});

describe("partitionOnboardingProjects", () => {
  it("keeps projects older than 30 days out of the default selection", () => {
    const recent = candidate("/projects/recent");
    const older = candidate("/projects/older", {
      lastActiveAt: "2026-07-01T12:00:00.000Z",
    });

    expect(partitionOnboardingProjects([recent, older], now)).toEqual({
      available: [recent, older],
      recent: [recent],
    });
  });

  it("counts and selects by the threads an import brings, not the all-time total", () => {
    // The import takes only the last 30 days: 9 threads ever, 6 of them recent.
    const busy = candidate("/projects/t3code", { threadCount: 9, recentThreadCount: 6 });
    const stale = candidate("/projects/stale", { threadCount: 9, recentThreadCount: 2 });

    expect(importableThreadCount(busy)).toBe(6);
    expect(partitionOnboardingProjects([busy, stale], now).recent).toEqual([busy]);
    // Servers predating the recent count report only the total.
    expect(importableThreadCount(candidate("/projects/legacy", { threadCount: 4 }))).toBe(4);
  });
});

describe("splitOnboardingProjectList", () => {
  const listed = (path: string) => ({ key: path, ...candidate(path) });
  const busy = listed("/projects/busy");
  const quiet = { ...listed("/projects/quiet"), threadCount: 2 };
  const added = listed("/projects/added");
  const isNew = (project: { readonly key: string }) => project !== added;

  it("picks recent repos and leaves qualifying temp projects under show more", () => {
    const temporary = { ...listed("/tmp/ui-skill-eval-cwd.GPrQtz"), temporary: true };
    const { available, recent } = partitionOnboardingProjects([quiet, busy, temporary, added], now);
    const split = splitOnboardingProjectList({
      available,
      recent: recent.filter(isNew),
      isNew,
    });

    expect(split).toEqual({ shown: [busy], more: [quiet, temporary], picked: new Set([busy.key]) });
  });

  it("shows the rest unpicked when nothing qualifies by default", () => {
    expect(
      splitOnboardingProjectList({ available: [quiet, busy, added], recent: [], isNew }),
    ).toEqual({ shown: [quiet, busy], more: [], picked: new Set() });
  });
});

describe("groupOnboardingProjects", () => {
  it("groups clones by origin, keeps local repos separate, and folds non-git folders away", () => {
    const main = candidate("/code/t3code", {
      git: github("pingdotgg/t3code"),
      threadCount: 79,
      lastActiveAt: "2026-08-21T12:00:00.000Z",
    });
    const clone = candidate("/code/clones/t3code-2", {
      git: github("pingdotgg/t3code"),
      threadCount: 13,
      lastActiveAt: "2026-08-10T12:00:00.000Z",
    });
    const older = candidate("/code/fleet", {
      git: github("t3dotgg/fleet"),
      threadCount: 295,
      lastActiveAt: "2026-08-22T00:00:00.000Z",
    });
    const local = candidate("/code/scratch-repo", { title: "scratch-repo" });
    const folder = candidate("/tmp/notes", { git: null });

    const grouped = groupOnboardingProjects([main, clone, older, local, folder]);

    expect(grouped.other).toEqual([folder]);
    expect(
      grouped.repositories.map((group) => ({
        label: group.label,
        paths: group.candidates.map((item) => item.path),
        threadCount: group.threadCount,
        lastActiveAt: group.lastActiveAt,
      })),
    ).toEqual([
      {
        label: "t3dotgg/fleet",
        paths: ["/code/fleet"],
        threadCount: 295,
        lastActiveAt: "2026-08-22T00:00:00.000Z",
      },
      {
        label: "pingdotgg/t3code",
        paths: ["/code/t3code", "/code/clones/t3code-2"],
        threadCount: 92,
        lastActiveAt: "2026-08-21T12:00:00.000Z",
      },
      {
        label: "scratch-repo",
        paths: ["/code/scratch-repo"],
        threadCount: 3,
        lastActiveAt: "2026-08-20T12:00:00.000Z",
      },
    ]);
  });
});

describe("resolveOnboardingProjectId", () => {
  const localEnvironmentId = EnvironmentId.make("local");
  const remoteEnvironmentId = EnvironmentId.make("remote");
  const localProjectId = ProjectId.make("local-project");

  it("finds an existing project by normalized root in the target environment", () => {
    const projects = [
      {
        id: ProjectId.make("remote-project"),
        environmentId: remoteEnvironmentId,
        workspaceRoot: "C:\\Work\\Repo",
      },
      {
        id: localProjectId,
        environmentId: localEnvironmentId,
        workspaceRoot: "C:\\Work\\Repo\\",
      },
    ];
    expect(
      resolveOnboardingProjectId(projects, localEnvironmentId, candidate("c:/work/repo")),
    ).toBe(localProjectId);
    expect(isNewOnboardingProject(projects)(localEnvironmentId, candidate("c:/work/repo"))).toBe(
      false,
    );
  });

  it("does not reuse a project from another environment", () => {
    const projects = [
      {
        id: ProjectId.make("remote-project"),
        environmentId: remoteEnvironmentId,
        workspaceRoot: "/projects/repo",
      },
    ];
    expect(
      resolveOnboardingProjectId(projects, localEnvironmentId, candidate("/projects/repo")),
    ).toBeNull();
    expect(isNewOnboardingProject(projects)(localEnvironmentId, candidate("/projects/repo"))).toBe(
      true,
    );
  });
});
