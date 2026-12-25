import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT, useMessages, Var } from "gt-react";
import { useEnvironmentScope } from "../../state/session";
import { childThreadApprovalsAtom, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  inboxApprovalKey,
  inboxDeliveryError,
  queueInboxDecision,
  useInboxDecisions,
} from "../fork/inboxDecisionQueue";
import { ApprovalRequestDetails } from "./ApprovalRequestDetails";
import { ApprovalText } from "./ApprovalText";
import { InlineButton } from "../ui/button";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";

function ChildApproval({
  entry,
  onOpenThread,
}: {
  entry: ChildThreadApproval;
  onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const gt = useGT();
  const messages = useMessages();
  const { approval } = entry;
  const isAppAccess = approval.requestKind === "mcp-elicitation" && !approval.pushHooks;
  const key = inboxApprovalKey(entry.thread, approval.requestId);
  const responding = useInboxDecisions().has(key);
  const childLink = (
    <InlineButton onClick={() => onOpenThread(entry.thread.threadId, entry.thread.environmentId)}>
      {entry.title}
    </InlineButton>
  );
  return (
    <section
      aria-label={gt`Approval from ${{ title: entry.title }}`}
      className="rounded-lg border border-border bg-background p-3 text-xs"
    >
      <p className="mb-2 font-medium">
        <T>
          Approval needed from <Var>{childLink}</Var>
        </T>
      </p>
      {approval.pushHooks ? (
        <>
          <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : isAppAccess ? (
        <ApprovalRequestDetails
          approval={approval}
          label={gt`App access approval`}
          environmentId={entry.thread.environmentId}
        />
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
      {approval.responseCapability !== "live" ? (
        <p className="mt-2 text-warning">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </p>
      ) : null}
      {!isAppAccess && approval.reason ? (
        <p className="mt-2 text-muted-foreground">{approval.reason}</p>
      ) : null}
      {!isAppAccess && approval.fullAccessOverride ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          environmentId={entry.thread.environmentId}
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={async (requestId, decision, label) => {
            if (!canRespond || responding || approval.responseCapability !== "live") return;
            const failureMessage = gt`Failed to submit approval decision.`;
            queueInboxDecision({
              key,
              action: label,
              description: entry.title,
              detail: approval.mcpTool ?? approval.appName,
              failureMessage,
              commit: async () =>
                inboxDeliveryError(
                  await respond({
                    environmentId: entry.thread.environmentId,
                    input: { threadId: entry.thread.threadId, requestId, decision },
                  }),
                  failureMessage,
                  messages,
                ),
            });
          }}
        />
      </div>
    </section>
  );
}

export function ChildThreadApprovals({
  threadRef,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef | null;
  onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const approvals = useAtomValue(childThreadApprovalsAtom(threadRef));
  if (approvals.length === 0) return null;
  return (
    <div className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto">
      {approvals.map((entry) => (
        <ChildApproval
          key={JSON.stringify([
            entry.thread.environmentId,
            entry.thread.threadId,
            entry.approval.requestId,
          ])}
          entry={entry}
          onOpenThread={onOpenThread}
        />
      ))}
    </div>
  );
}
