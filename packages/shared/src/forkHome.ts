// oxlint-disable effecttsgo/node-builtin-import -- Electron needs the profile path before its Effect runtime starts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export function defaultForkHome(home: string, joinPath = NodePath.join): string {
  const current = joinPath(home, ".forkt");
  const legacy = joinPath(home, ".t3-fork-lab");
  // A private updater can create a sync folder before either app has ever run.
  const hasProfile = (root: string) =>
    ["userdata", "dev", "worktrees"].some((name) => NodeFS.existsSync(joinPath(root, name)));
  return hasProfile(legacy) && !hasProfile(current) ? legacy : current;
}
