import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { type RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { useSyncExternalStore } from "react";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react";
import type { M } from "gt-react";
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

export function inboxApprovalKey(ref: ScopedThreadRef, requestId: RuntimeRequestId) {
  return inboxDecisionKey(ref, `approval:${requestId}`);
}

export function beginApprovalDelivery(key: string) {
  if (decisions.has(key)) return undefined;
  setDecision(key, { phase: "sending" });
  return (success: boolean) => setDecision(key, success ? { phase: "committed" } : undefined);
}

export function inboxDeliveryError(
  result: AtomCommandResult<unknown, unknown>,
  failureMessage: string,
  m: M,
) {
  if (isAtomCommandOutcomeUnknown(result))
    return m(msg("Delivery could not be confirmed. Check the conversation before retrying."));
  return result._tag === "Success"
    ? null
    : (thrownErrorMessage(squashAtomCommandFailure(result), m) ?? failureMessage);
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

/** Shares pending decisions across views in this browser tab. */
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
  restoreFocus?: () => void;
}) {
  if (decisions.has(key)) return;
  const queued: QueuedDecision = { phase: "queued", action, description, detail, undo };

  function undo() {
    if (decisions.get(key) !== queued) return;
    clearTimeout(timer);
    if (!restoreFocus) moveFocusFromInboxToast(key);
    setDecision(key);
    restoreFocus?.();
  }

  const timer = setTimeout(async () => {
    if (decisions.get(key) !== queued) return;
    moveFocusFromInboxToast(key);
    setDecision(key, { phase: "sending" });

    const error = await commit().catch(() => failureMessage);
    setDecision(key, error === null ? { phase: "committed" } : undefined);
    if (error !== null) {
      restoreFocus?.();
      toastManager.add({ title: failureMessage, description: error, type: "error" });
    }
  }, undoWindowMs);
  setDecision(key, queued);
}
