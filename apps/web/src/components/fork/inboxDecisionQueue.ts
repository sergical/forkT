import { useSyncExternalStore } from "react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { toastManager } from "../ui/toast";

const undoWindowMs = 12_000;
export type QueuedDecision = {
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

export function moveFocusFromInboxToast(key: string) {
  const toast = document.activeElement?.closest<HTMLElement>("[data-inbox-toast]");
  if (!toast || toast.dataset.inboxToast !== key) return;
  const other = [...document.querySelectorAll<HTMLElement>("[data-inbox-toast]")]
    .find((item) => item !== toast)
    ?.querySelector("button");
  (other ?? document.querySelector<HTMLElement>("[data-inbox-decisions]"))?.focus({
    preventScroll: !other,
  });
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
    moveFocusFromInboxToast(key);
    setDecision(key, { phase: "sending" });

    const error = await commit().catch(() => failureMessage);
    setDecision(key, error === null ? { phase: "committed" } : undefined);
    if (error !== null) {
      restoreFocus();
      toastManager.add({ title: failureMessage, description: error, type: "error" });
    }
  }, undoWindowMs);
  setDecision(key, queued);
}
