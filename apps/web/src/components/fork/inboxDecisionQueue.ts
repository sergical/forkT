import { useSyncExternalStore } from "react";
import { msg } from "gt-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { m } from "~/i18n/messages";
import { toastManager } from "../ui/toast";

const undoWindowMs = 12_000;
type QueuedDecision = {
  phase: "queued";
  action: string;
  description: string;
  detail: string | undefined;
  undo: () => void;
};
type Decision = QueuedDecision | { phase: "sending" | "committed" };
let decisions: ReadonlyMap<string, Decision> = new Map();
const listeners = new Set<() => void>();

export function inboxDecisionKey(ref: ScopedThreadRef, requestKey: string) {
  return JSON.stringify([ref.environmentId, ref.threadId, requestKey]);
}

function subscribeToDecisions(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setDecision(key: string, decision?: Decision) {
  const next = new Map(decisions);
  if (decision) next.set(key, decision);
  else next.delete(key);
  decisions = next;
  for (const listener of listeners) listener();
}

const readDecisions = () => decisions;

/** Shares pending decisions between the Inbox and its project settings view in this browser tab. */
export function useInboxDecisions() {
  return useSyncExternalStore(subscribeToDecisions, readDecisions);
}

export function inboxUndoId(key: string) {
  return `inbox-undo-${encodeURIComponent(key)}`;
}

/** Keep the response in this tab until the Undo window ends, before any provider RPC is sent. */
export function queueInboxDecision({
  key,
  action,
  description,
  detail,
  failureMessage,
  commit,
  restoreFocus,
}: {
  key: string;
  action: string;
  description: string;
  detail: string | undefined;
  failureMessage: string;
  commit: () => Promise<string | null>;
  restoreFocus: () => void;
}) {
  if (decisions.has(key)) return;
  const queued: QueuedDecision = { phase: "queued", action, description, detail, undo };

  function undo() {
    if (decisions.get(key) !== queued) return;
    clearTimeout(timer);
    setDecision(key);
    restoreFocus();
  }

  const timer = setTimeout(async () => {
    if (decisions.get(key) !== queued) return;
    if (document.activeElement?.id === inboxUndoId(key)) {
      const inbox = document.querySelector<HTMLElement>("[data-inbox-decisions]");
      const nextUndo = [...decisions].find(
        ([otherKey, decision]) => otherKey !== key && decision.phase === "queued",
      );
      const next = nextUndo && document.getElementById(inboxUndoId(nextUndo[0]));
      (next || inbox)?.focus({ preventScroll: !next });
    }
    setDecision(key, { phase: "sending" });

    const error = await commit().catch(() => failureMessage);
    setDecision(key, error === null ? { phase: "committed" } : undefined);
    if (error !== null) restoreFocus();
    toastManager.add({
      title: error === null ? m(msg("Decision sent")) : failureMessage,
      description: error === null ? `${action} · ${description}` : error,
      type: error === null ? "success" : "error",
    });
  }, undoWindowMs);
  setDecision(key, queued);
}
