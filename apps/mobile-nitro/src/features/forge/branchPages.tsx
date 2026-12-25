import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VcsListRefsResult, VcsRef } from "@t3tools/contracts/git";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useEffect, useMemo, useState } from "react";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { formatQueryError } from "../../state/forge.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { TextButton } from "./ForgeUI.tsx";

const PAGE_SIZE = 100;
const FIRST_PAGE: ReadonlyArray<number | undefined> = [undefined];
const NO_PAGES = Atom.make<ReadonlyArray<AsyncResult.AsyncResult<VcsListRefsResult, unknown>>>([]);

/** apps/mobile's branchBadgeLabel, as a row subtitle. */
export function branchBadge(
  branch: VcsRef,
  project: EnvironmentProject | null,
  m: MessageResolver,
): string | undefined {
  if (branch.current) {
    return m(msg({ context: "branch badge, the checked-out branch" })`current`);
  }
  if (branch.worktreePath && branch.worktreePath !== project?.workspaceRoot) {
    return m(msg({ context: "branch badge, checked out in another worktree" })`worktree`);
  }
  if (branch.isRemote) {
    return m(msg({ context: "branch badge, a remote-tracking branch" })`remote`);
  }
  if (branch.isDefault) {
    return m(msg({ context: "branch badge, the repository default branch" })`default`);
  }
  return undefined;
}

/** Each page of the refs matching `query`; a new query starts again from the first. */
export function useBranchPages(
  environmentId: EnvironmentId | null,
  cwd: string | null,
  query: string,
) {
  const [pagination, setPagination] = useState<{
    readonly query: string;
    readonly cursors: ReadonlyArray<number | undefined>;
  }>({ query, cursors: FIRST_PAGE });
  const cursors = pagination.query === query ? pagination.cursors : FIRST_PAGE;
  const pagesAtom = useMemo(
    () =>
      environmentId === null || cwd === null || cwd === ""
        ? NO_PAGES
        : Atom.make((get) =>
            cursors.map((cursor) =>
              get(
                vcsEnvironment.listRefs({
                  environmentId,
                  input: {
                    cwd,
                    limit: PAGE_SIZE,
                    ...(query.length > 0 ? { query } : {}),
                    ...(cursor === undefined ? {} : { cursor }),
                  },
                }),
              ),
            ),
          ),
    [cursors, cwd, environmentId, query],
  );
  const results = useAtomValue(pagesAtom);
  const pages = results.flatMap((result) => {
    const page = AsyncResult.getOrElse(result, () => null);
    return page === null ? [] : [page];
  });
  const refs = new Map<string, VcsRef>();
  for (const page of pages) for (const ref of page.refs) refs.set(ref.name, ref);
  const failed = results.find((result) => result._tag === "Failure");
  const nextCursor = pages.length === results.length ? (pages.at(-1)?.nextCursor ?? null) : null;
  return {
    branches: [...refs.values()],
    loaded: pages.length > 0,
    loading: results.length > 0 && pages.length < results.length && failed === undefined,
    error: failed?._tag === "Failure" ? formatQueryError(failed.cause) : null,
    loadMore:
      nextCursor === null
        ? null
        : () => setPagination({ query, cursors: [...cursors, nextCursor] }),
  };
}

/** Loads the next page as it scrolls into view, as apps/mobile's onEndReached does. */
export function LoadMoreRow(props: { readonly onLoad: () => void }) {
  const m = useMessages();
  // The native List mounts this cell as it nears the viewport; each page gives it a new key.
  useEffect(() => {
    props.onLoad();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once per mounted footer, not per render
  }, []);
  return <TextButton label={m(msg("Load more"))} onPress={props.onLoad} />;
}
