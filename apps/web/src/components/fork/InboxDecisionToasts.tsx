import { T, useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  moveFocusFromInboxToast,
  type QueuedDecision,
  useInboxDecisions,
} from "./inboxDecisionQueue";

export function InboxDecisionToasts() {
  const decisions = useInboxDecisions();
  const gt = useGT();
  const queued = [...decisions].flatMap(([key, decision]) =>
    decision.phase === "queued" ? [{ key, ...decision }] : [],
  );

  return (
    <div
      aria-live="polite"
      aria-relevant="additions"
      data-inbox-decision-toasts
      className="pointer-events-none fixed inset-x-3 bottom-3 z-100 max-h-[35dvh] max-w-80 space-y-2 overflow-y-auto overscroll-contain px-1 sm:inset-x-auto sm:start-4 sm:w-80"
    >
      {queued.length > 0 && (
        <span className="sr-only" id="inbox-undo-window">
          {gt`Sends after 12 seconds. Reloading before then cancels the decision.`}
        </span>
      )}
      {queued.map(({ key, ...decision }) => (
        <InboxDecisionToast key={key} decisionKey={key} decision={decision} />
      ))}
    </div>
  );
}

function InboxDecisionToast({
  decisionKey,
  decision,
}: {
  decisionKey: string;
  decision: QueuedDecision;
}) {
  const gt = useGT();
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  const summary = `${decision.action} · ${decision.description}`;
  const description = decision.detail ? `${summary} · ${decision.detail}` : summary;
  function dismiss() {
    moveFocusFromInboxToast(decisionKey);
    setDismissed(true);
  }
  return (
    <div
      data-inbox-toast={decisionKey}
      className="pointer-events-auto flex items-center gap-1 rounded-lg border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11"
    >
      <SharedTooltipTrigger render={<div className="min-w-0 flex-1" />} label={description}>
        <p className="font-medium">{gt`Decision queued`}</p>
        <p className="truncate text-muted-foreground">{summary}</p>
        {decision.detail && <p className="truncate text-muted-foreground">{decision.detail}</p>}
      </SharedTooltipTrigger>
      <Button
        size="sm"
        variant="outline"
        aria-label={gt`Undo decision: ${{ description }}`}
        aria-describedby="inbox-undo-window"
        onClick={decision.undo}
      >
        <T>Undo</T>
      </Button>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt`Dismiss notification`}
        onClick={dismiss}
      >
        <XIcon aria-hidden />
      </Button>
    </div>
  );
}
