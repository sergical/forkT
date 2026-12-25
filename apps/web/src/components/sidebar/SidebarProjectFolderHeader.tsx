import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { ChevronDownIcon, EyeIcon, PinIcon, PlusIcon } from "lucide-react";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import { memo, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SharedTooltipTrigger, useSharedTooltip } from "../ui/shared-tooltip";

const PROJECT_DRAG_TYPE = "application/x-t3-project-folder";

// An older page can include internal Dream reviews. Count only threads the folder can display.
export const folderThreadCount = (count: number, hasOlder: boolean) =>
  !hasOlder ? String(count) : count === 0 ? "…" : `${count}+`;

const FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const FOLDER_DOT_LABEL = {
  attention: msg("A hidden thread needs your input."),
  failed: msg("A hidden thread failed."),
  unread: msg("A hidden thread has an unread result."),
  working: msg("A hidden thread is working."),
} as const;

/** The most urgent status among threads the list does not show, with this device's visits. */
function useSidebarFolderDot(threads: readonly EnvironmentThreadShell[]) {
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  if (threads.some((thread) => thread.hasActionableProposedPlan)) return "attention";
  return threads.length > 0
    ? resolveSidebarFolderDot(
        threads.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
      )
    : null;
}

function SidebarFolderDot({ dot }: { dot: keyof typeof FOLDER_DOT_CLASS_NAME }) {
  return (
    <span
      aria-hidden
      className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}
    />
  );
}

function folderSection(group: SidebarProjectSnapshot) {
  return group.archived ? "archived" : group.pinned ? "pinned" : "open";
}

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

/**
 * A project folder in the boring sidebar. It reads like a shelf header: a trailing
 * count and chevron, with the count only while closed and a status dot whenever hidden
 * threads need you.
 */
export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  /** The folder's threads, not counting its coordinator; shown while closed. */
  threadCount: number;
  hasOlder: boolean;
  /** Hidden from the list on this device; the folder's action shows it again. */
  hidden: boolean;
  onShow: (group: SidebarProjectSnapshot) => void;
  onDragProject: ((key: string | null) => void) | undefined;
  draggedProject: SidebarProjectSnapshot | undefined;
  onDropProject: (group: SidebarProjectSnapshot) => void;
  onToggle: (group: SidebarProjectSnapshot) => void;
  onNewThread: (group: SidebarProjectSnapshot) => void;
  onContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { group, collapsed, hiddenThreads } = props;
  const [dragOver, setDragOver] = useState(false);
  const [cutOffName, setCutOffName] = useState<string | null>(null);
  const canDrop =
    props.onDragProject &&
    props.draggedProject &&
    props.draggedProject !== group &&
    folderSection(props.draggedProject) === folderSection(group);
  if (dragOver && !canDrop) setDragOver(false);
  const rowId = sidebarFolderRowId(group.projectKey);
  const dot = useSidebarFolderDot(hiddenThreads);
  const count = props.threadCount;
  const hasCount = collapsed && (count > 0 || props.hasOlder);
  const countLabel =
    props.hasOlder && collapsed
      ? count === 0
        ? gt`Older threads available`
        : `${gt`All threads`} · ${folderThreadCount(count, true)}`
      : hasCount
        ? m(
            msg`${plural({ count }, { one: part`${{ count }} hidden thread`, other: part`${{ count }} hidden threads` })}`,
          )
        : undefined;
  const description = [dot ? m(FOLDER_DOT_LABEL[dot]) : undefined, countLabel]
    .filter(Boolean)
    .join(" · ");
  const folderTooltip = useSharedTooltip(
    { render: () => description, contentKey: description, side: "right" },
    description !== "",
  );
  return (
    <li
      data-testid="sidebar-project-folder"
      className="group/project-folder relative mt-2 list-none first:mt-0"
    >
      <button
        {...folderTooltip}
        type="button"
        data-sidebar-row={rowId}
        data-project-folder={group.projectKey}
        aria-expanded={!collapsed}
        aria-description={description || undefined}
        draggable={!!props.onDragProject}
        onDragStart={(event) => {
          event.dataTransfer.setData(PROJECT_DRAG_TYPE, "");
          event.dataTransfer.effectAllowed = "move";
          props.onDragProject?.(group.projectKey);
        }}
        onDragEnd={() => props.onDragProject?.(null)}
        onDragOver={(event) => {
          if (!canDrop || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setDragOver(true);
        }}
        onDragLeave={(event) => {
          if (
            event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget)
          )
            return;
          setDragOver(false);
        }}
        onDrop={(event) => {
          if (!canDrop || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) return;
          event.preventDefault();
          setDragOver(false);
          props.onDropProject(group);
        }}
        data-thread-move-over={dragOver ? "" : undefined}
        onClick={() => props.onToggle(group)}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            group,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className="flex h-8 w-full cursor-pointer pointer-coarse:min-h-11 [&[draggable=true]]:cursor-grab items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-thread-move-over:bg-sidebar-row-hover data-thread-move-over:ring-1 data-thread-move-over:ring-inset data-thread-move-over:ring-primary/70"
      >
        <ProjectFavicon
          project={group}
          fallbackProjects={groupIconFallbacks(group.memberProjects, group)}
          className="pointer-events-none size-4 shrink-0"
        />
        <SharedTooltipTrigger
          render={
            <span
              ref={(name) => {
                if (name === null) return;
                return observeResize(name, () =>
                  setCutOffName(name.scrollWidth > name.clientWidth ? group.displayName : null),
                );
              }}
              className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90"
              dir={textDirection(group.displayName)}
            />
          }
          label={group.displayName}
          align="start"
          disabled={cutOffName !== group.displayName}
        >
          {group.displayName}
        </SharedTooltipTrigger>
        {group.pinned ? (
          <PinIcon
            aria-label={gt`Pinned`}
            role="img"
            className="size-3 shrink-0 text-sidebar-muted-foreground"
          />
        ) : null}
        {dot ? <SidebarFolderDot dot={dot} /> : null}
        {/* Reserve the new-thread button's space so it cannot move under a pointer aimed at green. */}
        <span
          className={cn(
            "flex min-w-0 shrink-0 justify-end group-hover/project-folder:min-w-4 group-has-[[data-sidebar-action-for]:focus]/project-folder:min-w-4 pointer-coarse:min-w-4",
            dot === "unread" && "min-w-4",
            !hasCount &&
              dot !== "unread" &&
              "-ml-2.5 group-hover/project-folder:ml-0 group-has-[[data-sidebar-action-for]:focus]/project-folder:ml-0 pointer-coarse:ml-0",
          )}
        >
          {hasCount ? (
            <span
              aria-hidden
              className="text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible group-has-[[data-sidebar-action-for]:focus]/project-folder:invisible pointer-coarse:invisible"
            >
              {folderThreadCount(count, props.hasOlder)}
            </span>
          ) : null}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform motion-reduce:transition-none",
            collapsed && "-rotate-90",
          )}
        />
      </button>
      {/* Sits over the count, which hides on hover or focus, and left of the chevron. */}
      <span className="absolute inset-y-0 right-6 flex items-center opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100">
        {props.hidden ? (
          <SharedTooltipTrigger
            render={
              <Button
                data-sidebar-action-for={rowId}
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Show in sidebar`}
                onClick={() => props.onShow(group)}
              />
            }
            label={gt`Show in sidebar`}
          >
            <EyeIcon aria-hidden />
          </SharedTooltipTrigger>
        ) : (
          <SharedTooltipTrigger
            render={
              <Button
                data-sidebar-action-for={rowId}
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`New thread in ${{ project: group.displayName }}`}
                onClick={() => props.onNewThread(group)}
              />
            }
            label={
              <>
                <T>
                  New thread in <Var>{group.displayName}</Var>
                </T>
              </>
            }
          >
            <PlusIcon aria-hidden />
          </SharedTooltipTrigger>
        )}
      </span>
    </li>
  );
});

const NO_THREADS: readonly EnvironmentThreadShell[] = [];

/**
 * Leads the folders this device hides from the list. Closed, it keeps their most urgent status, so
 * hiding a project never hides that something there needs you.
 */
export function SidebarHiddenProjectsHeader(props: {
  folders: ReadonlyArray<{ readonly folderThreads: readonly EnvironmentThreadShell[] }>;
  expanded: boolean;
  onToggle: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const dot = useSidebarFolderDot(
    props.expanded ? NO_THREADS : props.folders.flatMap((folder) => folder.folderThreads),
  );
  return (
    <li className="mt-2 list-none" data-testid="sidebar-hidden-projects">
      <CollapsibleSectionHeader
        variant="panel"
        data-sidebar-row="shelf:hidden-projects"
        aria-description={[dot ? m(FOLDER_DOT_LABEL[dot]) : null, props.folders.length]
          .filter(Boolean)
          .join(" · ")}
        expanded={props.expanded}
        onClick={props.onToggle}
        accessory={
          <span aria-hidden className="flex items-center gap-2 font-normal tabular-nums">
            {dot ? <SidebarFolderDot dot={dot} /> : null}
            {props.folders.length}
          </span>
        }
      >
        {gt`Hidden projects`}
      </CollapsibleSectionHeader>
    </li>
  );
}
