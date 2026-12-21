import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useGT } from "gt-react";

import { textDirection } from "~/textDirection";
import { useUiStateStore } from "../../uiStateStore";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { useTruncatedTitleTooltip } from "../ui/shared-tooltip";
import { resolveHeadingStatus } from "./SidebarThreadGroup";
import {
  quietFolderStatusClassName,
  resolveThreadStatusPresentation,
  TopStatusIcon,
} from "./SidebarThreadRow";

/**
 * A Main request inside a project folder's thread list, over the workers that serve it. The
 * name is the request's own title; closed, it shows its most urgent worker's status.
 */
export function SidebarRequestHeading(props: {
  rowId: string;
  parentRow: string;
  title: string;
  collapsed: boolean;
  inInboxEnvironment: boolean;
  members: readonly EnvironmentThreadShell[];
  onToggle: (rowId: string) => void;
}) {
  const gt = useGT();
  const { collapsed, members } = props;
  const localLastVisitedAtById = useUiStateStore((state) =>
    collapsed ? state.threadLastVisitedAtById : null,
  );
  const headingStatus = localLastVisitedAtById
    ? resolveHeadingStatus(members, localLastVisitedAtById, true)
    : null;
  const status = headingStatus
    ? resolveThreadStatusPresentation(gt, { ...headingStatus, woke: false })
    : null;
  const title = props.title.trim() || gt`Request`;
  const { titleRef, trigger } = useTruncatedTitleTooltip(title, "right");
  return (
    <li className="list-none ps-7">
      <CollapsibleSectionHeader
        variant="panel"
        tone="emphasized"
        data-sidebar-row={props.rowId}
        data-sidebar-parent={props.parentRow}
        expanded={!collapsed}
        {...trigger}
        aria-description={status?.label ?? String(members.length)}
        onClick={() => props.onToggle(props.rowId)}
        accessory={
          <span aria-hidden className="flex min-w-3 justify-center font-normal tabular-nums">
            {status ? (
              <TopStatusIcon
                icon={status.icon}
                className={
                  (props.inInboxEnvironment && quietFolderStatusClassName(status.icon)) ||
                  status.className
                }
              />
            ) : (
              members.length
            )}
          </span>
        }
      >
        <span className="block truncate" ref={titleRef} dir={textDirection(title)}>
          {title}
        </span>
      </CollapsibleSectionHeader>
    </li>
  );
}
