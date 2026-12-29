import { isForkMainCoordinatorThreadId } from "@t3tools/contracts/forkCoordinator";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { useQuietThreadShell } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  fullAccessOverrideExplanation,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import { msg, T, useMessages, Var } from "gt-react";
import { useState, type ReactNode } from "react";
import { ApprovalText } from "./ApprovalText";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { APP_BASE_NAME } from "~/branding";

export function ApprovalRequestDetails({
  approval,
  label,
  workspace,
  scope,
  environmentId,
}: {
  approval: ThreadPendingApproval;
  label: string;
  workspace?: string | undefined;
  scope?: ReactNode;
  environmentId?: EnvironmentId | undefined;
}) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const isThreadRead = approval.mcpTool === "t3_thread_read";
  const isAppAccess = approval.requestKind === "mcp-elicitation";
  const showPrompt =
    approval.requestKind === "command" || (isAppAccess && !approval.mcpTool && !approval.pushHooks);
  const nearby = approval.nearbyReadTarget;
  const nearbyEnvironment = nearby?.environmentId ?? environmentId;
  const nearbyRef =
    nearby && nearbyEnvironment
      ? { environmentId: nearbyEnvironment, threadId: nearby.threadId }
      : null;
  const nearbyThread = useQuietThreadShell(nearbyRef);
  const preview = approval.mcpTool ?? approval.detail?.trimStart().split("\n", 1)[0];
  return (
    <div className="min-w-0 space-y-1.5 text-xs text-muted-foreground">
      {approval.pushHooks ? (
        <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
      ) : showPrompt && approval.detail ? (
        <ApprovalText text={approval.detail} label={label} />
      ) : (
        preview && (
          <p className="truncate font-mono text-foreground" dir="auto">
            {preview}
          </p>
        )
      )}
      {isThreadRead ? (
        <p>
          <T>
            Lets Codex ask <Var name="app">{APP_BASE_NAME}</Var> to read a conversation.{" "}
            <Var name="app">{APP_BASE_NAME}</Var> still checks access. The permission prompt does
            not name the target conversation.
          </T>
        </p>
      ) : isAppAccess ? (
        <p>
          <T>Approves the app request shown here. The provider may omit the target or effect.</T>
        </p>
      ) : null}
      {nearbyRef && nearbyThread && (
        <p>
          <T>
            Nearby tool activity names{" "}
            <Var>
              <Link
                to="/$environmentId/$threadId"
                params={buildThreadRouteParams(nearbyRef)}
                className="underline underline-offset-4"
              >
                {isForkMainCoordinatorThreadId(nearbyThread.id)
                  ? m(msg("Main coordinator"))
                  : nearbyThread.title}
              </Link>
            </Var>
            . Codex did not link that activity to this approval.
          </T>
        </p>
      )}
      {isAppAccess && (
        <p>
          <T>Approve allows this request once. Decline refuses it.</T>
        </p>
      )}
      {approval.reason && <p className="line-clamp-2 wrap-anywhere">{approval.reason}</p>}
      <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary className="w-fit cursor-pointer rounded-sm underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring">
          <T>Approval details</T>
        </summary>
        {expanded && (
          <div className="mt-2 space-y-2 rounded-md border border-border bg-background p-2 wrap-anywhere">
            {scope}
            {workspace && (
              <p>
                <T>
                  Requesting workspace <Var>{workspace}</Var>
                </T>
              </p>
            )}
            {approval.appName && (
              <p>
                <T>
                  App <Var>{approval.appName}</Var>
                </T>
              </p>
            )}
            {approval.detail ? (
              !showPrompt && <ApprovalText text={approval.detail} label={label} fullText />
            ) : (
              <p>
                <T>The provider did not supply request details.</T>
              </p>
            )}
            <p>{approval.reason ?? <T>The provider did not supply a reason.</T>}</p>
            {isAppAccess && (
              <p>
                <T>Any longer grant is listed under More approval options.</T>
              </p>
            )}
            {approval.fullAccessOverride && (
              <p>{fullAccessOverrideExplanation(approval.fullAccessOverride, m)}</p>
            )}
          </div>
        )}
      </details>
    </div>
  );
}
