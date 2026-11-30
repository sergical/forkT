// @effect-diagnostics nodeBuiltinImport:off -- T3 Code's database must be opened read-only, without forkT migrations.
import * as NodeSqlite from "node:sqlite";
import type { T3CodeFolder } from "@t3tools/contracts";
import { AgentSessionScanError } from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { parseGitfileTarget } from "./worktreeContainer.ts";

function readFolders(database: string): T3CodeFolder[] {
  const db = new NodeSqlite.DatabaseSync(database, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; BEGIN");
    const hasV2 = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'orchestration_v2_projection_threads'")
      .get();
    const projectColumns = db.prepare("PRAGMA table_info(projection_projects)").all();
    const activeProject = projectColumns.some((column) => column.name === "archived_at")
      ? "p.deleted_at IS NULL AND p.archived_at IS NULL"
      : "p.deleted_at IS NULL";
    const roots = db
      .prepare(
        `SELECT p.workspace_root AS path, p.title FROM projection_projects p WHERE ${activeProject} ORDER BY p.title`,
      )
      .all();
    const threadTable = hasV2 ? "orchestration_v2_projection_threads" : "projection_threads";
    const threadColumns = db.prepare(`PRAGMA table_info(${threadTable})`).all();
    const worktree = hasV2 ? "json_extract(t.payload_json,'$.worktreePath')" : "t.worktree_path";
    const checkouts =
      threadColumns.length === 0
        ? []
        : db
            .prepare(`
      SELECT DISTINCT ${worktree} AS path, p.title
      FROM ${threadTable} t JOIN projection_projects p ON p.project_id=t.project_id
      WHERE ${activeProject} AND t.deleted_at IS NULL AND ${worktree} IS NOT NULL
      ORDER BY p.title, path`)
            .all();
    const folders: T3CodeFolder[] = [];
    for (const row of roots) {
      if (typeof row.path === "string" && typeof row.title === "string") {
        folders.push({ path: row.path, title: row.title, kind: "project" });
      }
    }
    for (const row of checkouts) {
      if (typeof row.path === "string" && typeof row.title === "string") {
        folders.push({
          path: row.path,
          title: row.title,
          kind: "worktree",
        });
      }
    }
    return folders;
  } finally {
    db.close();
  }
}

const scanError = (cause: unknown) =>
  new AgentSessionScanError({ operation: "read-projects", cause });

export const scanT3CodeFolders = Effect.fn("AgentSessionScanner.scanT3CodeFolders")(function* (
  home: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const data = path.join(home, ".t3", "userdata");
  const current = path.join(data, "statev2.sqlite");
  const exists = (file: string) => fs.exists(file).pipe(Effect.mapError(scanError));
  const file = (yield* exists(current)) ? current : path.join(data, "state.sqlite");
  if (!(yield* exists(file))) return [];
  const folders = yield* Effect.try({ try: () => readFolders(file), catch: scanError });
  const available = yield* Effect.forEach(
    folders,
    (folder) =>
      Effect.gen(function* () {
        if (!path.isAbsolute(folder.path)) return null;
        const real = yield* fs.realPath(folder.path);
        if ((yield* fs.stat(real)).type !== "Directory") return null;
        let branch: string | undefined;
        if (folder.kind === "worktree") {
          const pointer = parseGitfileTarget(yield* fs.readFileString(path.join(real, ".git")));
          if (!pointer) return null;
          const head = (yield* fs.readFileString(path.resolve(real, pointer, "HEAD"))).trim();
          if (head.startsWith("ref: refs/heads/")) branch = head.slice("ref: refs/heads/".length);
        }
        return {
          key: normalizeProjectPathForComparison(real),
          folder: { ...folder, path: real, ...(branch ? { branch } : {}) },
        };
      }).pipe(Effect.orElseSucceed(() => null)),
    { concurrency: 12 },
  );
  const unique = new Map<string, T3CodeFolder>();
  for (const entry of available) {
    if (entry && !unique.has(entry.key)) unique.set(entry.key, entry.folder);
  }
  return [...unique.values()];
});
