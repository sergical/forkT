import {
  fullAccessOverrideExplanation,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useMessages, Var } from "gt-react";
import { useState, type ReactNode } from "react";
import { ApprovalText } from "./ApprovalText";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";

export function ApprovalRequestDetails({
  approval,
  label,
  workspace,
  scope,
}: {
  approval: ThreadPendingApproval;
  label: string;
  workspace?: string | undefined;
  scope?: ReactNode;
}) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const isThreadRead = approval.mcpTool === "t3_thread_read";
  const preview = approval.mcpTool ?? approval.detail?.trimStart().split("\n", 1)[0];
  return (
    <div className="min-w-0 space-y-1.5 text-xs text-muted-foreground">
      {approval.pushHooks ? (
        <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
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
            Lets Codex ask T3 Code to read a conversation. T3 Code still checks access. Codex did
            not supply the target conversation.
          </T>
        </p>
      ) : approval.requestKind === "mcp-elicitation" ? (
        <p>
          <T>Approves the app request shown here. The provider may omit the target or effect.</T>
        </p>
      ) : null}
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
              <ApprovalText text={approval.detail} label={label} fullText />
            ) : (
              <p>
                <T>The provider did not supply request details.</T>
              </p>
            )}
            <p>{approval.reason ?? <T>The provider did not supply a reason.</T>}</p>
            {approval.requestKind === "mcp-elicitation" && (
              <p>
                <T>
                  Approve answers this request once. Any longer grant is listed under More approval
                  options.
                </T>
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
