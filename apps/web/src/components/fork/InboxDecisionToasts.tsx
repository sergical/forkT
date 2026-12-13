import { T, useGT } from "gt-react";
import { Button } from "../ui/button";
import { inboxUndoId, useInboxDecisions } from "./inboxDecisionQueue";

export function InboxDecisionToasts() {
  const decisions = useInboxDecisions();
  const gt = useGT();
  const title = gt`Decision queued`;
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
      {queued.map(({ key, action, description, detail, undo }) => {
        const summary = `${action} · ${description}`;
        const accessibleDescription = detail ? `${summary} · ${detail}` : summary;
        return (
          <div
            key={key}
            className="pointer-events-auto flex items-center gap-2 rounded-lg border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11"
          >
            <div className="min-w-0 flex-1">
              <p className="font-medium">{title}</p>
              <p className="truncate text-muted-foreground">{summary}</p>
              {detail && <p className="truncate text-muted-foreground">{detail}</p>}
            </div>
            <Button
              id={inboxUndoId(key)}
              size="sm"
              variant="outline"
              aria-label={gt`Undo decision: ${{ description: accessibleDescription }}`}
              aria-describedby="inbox-undo-window"
              onClick={undo}
            >
              <T>Undo</T>
            </Button>
          </div>
        );
      })}
    </div>
  );
}
