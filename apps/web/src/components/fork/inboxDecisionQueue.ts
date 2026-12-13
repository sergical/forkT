import { useSyncExternalStore } from "react";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { toastManager } from "../ui/toast";

const undoWindowMs = 12_000;
type QueuedDecision = { description: string } & (
  | { phase: "queued"; undo: () => void }
  | { phase: "sending" | "committed" }
);
const decisions = new Map<string, QueuedDecision>();
const listeners = new Set<() => void>();

function subscribeToDecisions(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notifyDecisionListeners() {
  for (const listener of listeners) listener();
}

/** Shares pending decisions between the Inbox and its project settings view in this browser tab. */
export function useQueuedInboxDecision(key: string) {
  return useSyncExternalStore(
    subscribeToDecisions,
    () => decisions.get(key),
    () => undefined,
  );
}

/** Keep the response in this tab until the Undo window ends, before any provider RPC is sent. */
export function queueInboxDecision({
  key,
  description,
  failureMessage,
  commit,
  beforeCommit,
  restoreFocus,
}: {
  key: string;
  description: string;
  failureMessage: string;
  commit: () => Promise<string | null>;
  beforeCommit: (undoFocused: boolean) => void;
  restoreFocus: () => void;
}) {
  if (decisions.has(key)) return;
  const undoId = `inbox-undo-${encodeURIComponent(key)}`;
  const queued = { phase: "queued", description, undo } as const;
  const isQueued = () => decisions.get(key) === queued;
  function undo() {
    if (!isQueued()) return;
    clearTimeout(timer);
    decisions.delete(key);
    notifyDecisionListeners();
    toastManager.close(toastId);
    restoreFocus();
    toastManager.add({ title: m(msg("Decision undone")), description, type: "info" });
  }

  const toastId = toastManager.add({
    title: m(msg("Decision queued")),
    description,
    type: "info",
    timeout: 0,
    actionProps: {
      id: undoId,
      children: m(msg("Undo")),
      "aria-label": m(msg`Undo decision: ${{ description }}`),
      onClick: undo,
    },
    data: {
      actionVariant: "outline",
      expandableContent: m(
        msg("Sends after 12 seconds. Reloading before then cancels the decision."),
      ),
    },
  });
  const timer = setTimeout(async () => {
    if (!isQueued()) return;
    beforeCommit(document.activeElement?.id === undoId);
    decisions.set(key, { phase: "sending", description });
    notifyDecisionListeners();
    toastManager.update(toastId, {
      title: m(msg("Sending decision…")),
      type: "loading",
      actionProps: { children: null },
    });

    const error = await commit().catch(() => failureMessage);
    if (error === null) {
      decisions.set(key, { phase: "committed", description });
    } else {
      decisions.delete(key);
    }
    notifyDecisionListeners();
    if (error !== null) restoreFocus();
    // Create a fresh toast so the result is announced even after the queued toast was dismissed.
    toastManager.close(toastId);
    toastManager.add({
      title: error === null ? m(msg("Decision sent")) : failureMessage,
      description: error === null ? description : error,
      type: error === null ? "success" : "error",
    });
  }, undoWindowMs);
  decisions.set(key, queued);
  notifyDecisionListeners();
}
