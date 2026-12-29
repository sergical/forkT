import {
  type ForkDreamEdit,
  type ForkDreamReview as ForkDreamReviewData,
  type ForkDreamSuggestion,
} from "@t3tools/contracts/forkDream";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import {
  dreamChangeActions,
  dreamChangesLabel,
  dreamDecisions,
  dreamEditStatuses,
  dreamMemoryKinds,
  dreamReviewNote,
  dreamSuggestionsLabel,
} from "@t3tools/client-runtime/state/fork-memory";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FilePenLineIcon,
  MessageSquareTextIcon,
  PencilIcon,
  PlusIcon,
} from "lucide-react";
import { useEnvironment } from "../../state/environments";
import { forkMemory } from "../../state/forkMemory";
import { useEnvironmentQuery } from "../../state/query";
import { isThreadRoutePathname } from "../../threadRoutes";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";

declare module "@tanstack/react-router" {
  interface HistoryState {
    dreamReviewOrigin?: string;
    dreamPanel?: { threadId: ThreadId; source?: { review: ThreadId; item: string } } | null;
  }
}

const linkClass =
  "inline-flex items-center gap-1 pointer-coarse:min-h-11 text-sm font-medium underline decoration-muted-foreground/50 underline-offset-4 hover:text-primary";

function DreamDetails({
  label,
  children,
  onReveal,
}: {
  label: string;
  children: ReactNode;
  onReveal?: () => void;
}) {
  return (
    <details
      onToggle={(event) => {
        if (event.currentTarget.open) onReveal?.();
      }}
    >
      <summary className="flex min-h-11 w-fit cursor-pointer list-none items-center gap-1.5 rounded-md text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <MessageSquareTextIcon className="size-3.5" aria-hidden />
        {label}
      </summary>
      <div className="space-y-3 py-2">{children}</div>
    </details>
  );
}

export function ForkDreamSourceReturn({
  thread,
  unavailable,
}: {
  thread: ScopedThreadRef;
  unavailable: boolean;
}) {
  const gt = useGT();
  const router = useRouter();
  const fromReview = useLocation({
    select: (location) => location.state.dreamReviewOrigin === thread.threadId,
  });
  return (
    <div className="chat-content-lane flex shrink-0 flex-wrap items-center gap-3 py-2 text-sm">
      <Link
        className={linkClass}
        to="/$environmentId/$threadId"
        params={thread}
        hash="dream-review"
        hashScrollIntoView={false}
        replace
        onClick={(event) => {
          if (
            fromReview &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey &&
            event.button === 0
          ) {
            event.preventDefault();
            router.history.back();
          }
        }}
      >
        {gt`Back to Dream review`}
      </Link>
      {unavailable && (
        <span role="status">
          {gt`The original message is unavailable. The review still has its excerpt.`}
        </span>
      )}
    </div>
  );
}

export function useDreamRefresh(running: boolean, refresh: () => void) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reply validation can finish after the last thread event.
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(refresh, 5000);
    return () => window.clearInterval(timer);
  }, [running, refresh]);
}

export function ForkDreamReview({
  thread,
  projectName,
  waiting,
}: {
  thread: ScopedThreadRef;
  projectName: string | undefined;
  waiting: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const open = useLocation({
    select: (location) =>
      location.hash === "dream-review" && isThreadRoutePathname(location.pathname, thread),
  });
  const navigate = useNavigate();
  const canRead = useAtomValue(forkMemory.dreamReview.permissionAtom(thread.environmentId));
  const query = useEnvironmentQuery(
    canRead
      ? forkMemory.dreamReview.query(
          {
            environmentId: thread.environmentId,
            input: { threadId: thread.threadId },
          },
          open ? "review" : "conversation",
        )
      : null,
  );
  useDreamRefresh(query.data?.state === "running", query.refresh);
  if (!canRead) return null;
  const review = query.data;
  if (!waiting && review?.state === "legacy") return null;
  const pending =
    review?.state === "ready"
      ? review.suggestions.filter((item) => item.status === "pending").length +
        review.edits.filter((item) => item.status === "pending").length
      : 0;
  const hasReview =
    review?.state === "ready" &&
    (review.suggestions.length > 0 || review.edits.length > 0 || review.changes.length > 0);
  const note = waiting
    ? gt`Dream is waiting for a response.`
    : review
      ? dreamReviewNote(review, m)
      : (query.error ??
        (query.isSuccess
          ? gt`Review details are unavailable. See the conversation.`
          : gt`Loading review…`));
  const scope = review?.main ? gt`Main` : review ? projectName : undefined;
  const close = () =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: thread,
      hash: "",
      replace: true,
      resetScroll: false,
    });
  return (
    <>
      {(waiting ||
        review?.state === "running" ||
        review?.state === "incomplete" ||
        hasReview ||
        query.error) && (
        <div className="shrink-0 border-b border-border/60">
          <div className="chat-content-lane flex flex-wrap items-center gap-x-3 py-2">
            {waiting || review?.state === "running" || review?.state === "incomplete" ? (
              <>
                <span className="text-sm text-muted-foreground">{note}</span>
                {review?.state === "incomplete" && !review.cancelled && (
                  <ReviewSettingsLink thread={thread} signIn={review.failure === "sign-in"} />
                )}
              </>
            ) : (
              <Link
                className={linkClass}
                to="/$environmentId/$threadId"
                params={thread}
                replace
                hash="dream-review"
                hashScrollIntoView={false}
              >
                {gt`Open Dream review`}
                {pending > 0 && ` · ${dreamSuggestionsLabel(pending, m)}`}
              </Link>
            )}
          </div>
        </div>
      )}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{gt`Dream review`}</DialogTitle>
            {scope && <p className="text-sm text-muted-foreground">{scope}</p>}
          </DialogHeader>
          <DialogPanel>
            {note && (
              <p className="text-sm" role="status">
                {note}
              </p>
            )}
            {review?.state === "incomplete" && !review.cancelled && (
              <ReviewSettingsLink thread={thread} signIn={review.failure === "sign-in"} />
            )}
            {query.error && (
              <Button variant="outline" onClick={query.refresh}>
                {gt`Retry`}
              </Button>
            )}
            {review?.state === "ready" && review.changes.length > 0 && (
              <DreamChanges thread={thread} changes={review.changes} />
            )}
            {review?.state === "ready" && <DreamItems thread={thread} review={review} />}
            <Button variant="link" onClick={close}>
              {gt`View conversation`}
            </Button>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}

export function ReviewSettingsLink({
  thread,
  signIn,
}: {
  thread: ScopedThreadRef;
  signIn: boolean;
}) {
  const gt = useGT();
  return signIn ? (
    <Link
      className={linkClass}
      to="/settings/providers"
      search={{ environmentId: thread.environmentId }}
    >{gt`Providers`}</Link>
  ) : (
    <Link
      className={linkClass}
      to="/settings/memories"
      search={{ environmentId: thread.environmentId }}
      hash="dream-model"
    >{gt`Memory and Dream settings`}</Link>
  );
}

export interface DreamQueueControls {
  initialItem: string | undefined;
  active: boolean;
  metadata: ReactNode;
  activate: () => void;
  pin: () => void;
  advance: () => void;
}

export function DreamItems({
  thread,
  review,
  queue,
}: {
  thread: ScopedThreadRef;
  review: ForkDreamReviewData;
  queue?: DreamQueueControls | undefined;
}) {
  const [selected, setSelected] = useState<string | null | undefined>(queue?.initialItem);
  const [lastDecision, setLastDecision] = useState<string>();
  const first =
    review.suggestions.find((s) => s.status === "pending")?.memoryId ??
    review.edits.find((e) => e.status === "pending")?.editId;
  const expanded = queue && !queue.active ? null : selected === undefined ? first : selected;
  const decide = useAtomCommand(forkMemory.decideDream);
  const canDecide = useAtomValue(forkMemory.decideDream.permissionAtom(thread.environmentId));
  const canUndo = useEnvironment(thread.environmentId)?.serverConfig?.environment.capabilities
    .forkDreamInbox;
  const choose = async (id: string, key: string, decision: "save" | "keep" | "undo" | "branch") => {
    queue?.pin();
    const result = await decide({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, suggestionId: id, decision },
    });
    if (result._tag === "Success") {
      setLastDecision(key);
      if (decision === "undo" || decision === "branch") {
        queue?.activate();
        setSelected(key);
      } else {
        setSelected(undefined);
        if (
          !result.value.suggestions.some((s) => s.status === "pending") &&
          !result.value.edits.some((e) => e.status === "pending")
        )
          queue?.advance();
      }
    }
  };
  const items = [...review.suggestions, ...review.edits];
  return (
    <div className="divide-y divide-border/60">
      {items.map((item) => {
        const id = "editId" in item ? item.editId : item.suggestionId;
        const key = "editId" in item ? item.editId : item.memoryId;
        if (queue && item.status !== "pending" && key !== lastDecision) return null;
        const open = expanded === key;
        return (
          <DreamItem
            key={key}
            thread={thread}
            item={item}
            id={id}
            open={open}
            toggle={() => {
              queue?.activate();
              setSelected(open ? null : key);
            }}
            metadata={queue?.metadata}
            canDecide={canDecide}
            canUndo={!!canUndo}
            choose={(decision) => void choose(id, key, decision)}
          />
        );
      })}
    </div>
  );
}

function DreamItem({
  thread,
  item,
  id,
  open,
  toggle,
  metadata,
  canDecide,
  canUndo,
  choose,
}: {
  thread: ScopedThreadRef;
  item: ForkDreamSuggestion | ForkDreamEdit;
  id: string;
  open: boolean;
  toggle: () => void;
  metadata: ReactNode;
  canDecide: boolean;
  canUndo: boolean;
  choose: (decision: "save" | "keep" | "undo" | "branch") => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const inPanel = useLocation({ select: (location) => !!location.state.dreamPanel });
  const rememberSource = () => {
    if (!inPanel) return;
    void navigate({
      replace: true,
      search: true,
      hash: true,
      resetScroll: false,
      state: (state) => ({
        ...state,
        dreamPanel: state.dreamPanel
          ? {
              ...state.dreamPanel,
              source: {
                review: thread.threadId,
                item: "editId" in item ? item.editId : item.memoryId,
              },
            }
          : null,
      }),
    });
  };
  const request = useAtomValue(forkMemory.dreamDecisionState(thread, id));
  const busy = request.status === "deciding" || request.status === "decided";
  const error = request.status === "failed" ? request.error : null;
  const edit = "editId" in item;
  const retire = !edit && item.action === "retire";
  const update = !edit && item.action === "update";
  const wording = edit ? null : retire ? (item.original ?? item.proposed) : item.proposed;
  const title = edit
    ? item.find === ""
      ? gt`Add to ${{ path: item.path }}`
      : gt`Edit ${{ path: item.path }}`
    : retire && item.original
      ? item.original.title
      : item.proposed.title;
  const Icon = edit ? FilePenLineIcon : retire ? ArchiveIcon : update ? PencilIcon : PlusIcon;
  const status = edit
    ? m(dreamEditStatuses[item.status])
    : retire && item.status === "saved"
      ? gt`Archived`
      : m(dreamDecisions[item.status]);
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <section aria-label={title} className="py-1 text-sm">
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={toggle}
          className="flex min-h-12 min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-start hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-foreground/5 text-muted-foreground">
            <Icon className="size-4" aria-hidden />
          </span>
          <span className="min-w-0 flex-1 font-medium wrap-anywhere">{title}</span>
          {item.status !== "pending" && (
            <span role="status" className="text-xs font-normal text-muted-foreground">
              {status}
            </span>
          )}
          <Chevron className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </button>
        {canUndo && !edit && (item.status === "saved" || item.status === "kept") && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy || !canDecide}
            onClick={() => choose("undo")}
          >{gt`Undo`}</Button>
        )}
      </div>
      {error && (
        <p role="alert" className="px-2 py-1 text-destructive">
          {error}
        </p>
      )}
      {open && (
        <div className="px-2 leading-relaxed sm:ps-12">
          {edit ? (
            <>
              {item.branchThreadId && (
                <Link
                  className={linkClass}
                  to="/$environmentId/$threadId"
                  params={{ environmentId: thread.environmentId, threadId: item.branchThreadId }}
                >
                  {gt`Open branch thread`} <ArrowUpRightIcon aria-hidden className="size-3.5" />
                </Link>
              )}
              {item.find && (
                <pre className="whitespace-pre-wrap wrap-anywhere text-muted-foreground line-through">
                  {item.find}
                </pre>
              )}
              <pre className="whitespace-pre-wrap wrap-anywhere">{item.replace}</pre>
            </>
          ) : (
            <>
              {item.original && update && (
                <div className="mb-3 text-muted-foreground">
                  <p className="mb-1 text-xs">
                    {gt`Current wording`} · {m(dreamMemoryKinds[item.original.kind])}
                  </p>
                  {item.original.title !== title && (
                    <p className="font-medium wrap-anywhere">{item.original.title}</p>
                  )}
                  <p className="whitespace-pre-wrap wrap-anywhere">{item.original.body}</p>
                </div>
              )}
              {wording && (
                <>
                  <p className="mb-1 text-xs text-muted-foreground">
                    {retire ? gt`Archive` : update ? gt`Suggested wording` : gt`New note`} ·{" "}
                    {m(dreamMemoryKinds[wording.kind])}
                  </p>
                  <p className="whitespace-pre-wrap wrap-anywhere">{wording.body}</p>
                </>
              )}
              {item.status === "stale" && <p>{gt`This note changed since Dream reviewed it.`}</p>}
            </>
          )}
          {(item.status === "pending" || item.status === "stale") && (
            <div className="mt-3 flex flex-wrap gap-2">
              {item.status === "pending" && (
                <Button
                  size="multiline"
                  disabled={!canDecide || busy}
                  onClick={() => choose(edit ? "branch" : "save")}
                >
                  {edit
                    ? gt`Open as branch`
                    : retire
                      ? gt`Archive`
                      : update
                        ? gt`Update note`
                        : gt`Save note`}
                </Button>
              )}
              <Button
                variant="outline"
                size="multiline"
                disabled={!canDecide || busy}
                onClick={() => choose("keep")}
              >
                {!edit && item.action === "new" ? gt`Dismiss` : gt`Keep as is`}
              </Button>
            </div>
          )}
          <DreamDetails label={gt`Reason and sources`} onReveal={rememberSource}>
            <p className="whitespace-pre-wrap wrap-anywhere">{item.reason}</p>
            <DreamSources thread={thread} sources={item.sources} />
            {metadata}
          </DreamDetails>
        </div>
      )}
    </section>
  );
}

export function DreamChanges({
  thread,
  changes,
}: {
  thread: ScopedThreadRef;
  changes: ForkDreamReviewData["changes"];
}) {
  const gt = useGT();
  const m = useMessages();
  const undo = useAtomCommand(forkMemory.undo, { label: "undo Dream changes" });
  const canUndo = useAtomValue(forkMemory.undo.permissionAtom(thread.environmentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = changes.filter((change) => !change.undone);
  const run = async () => {
    setBusy(true);
    setError(null);
    const result = await undo({
      environmentId: thread.environmentId,
      input: { batchId: changes[0]!.batchId },
    });
    setBusy(false);
    if (result._tag === "Failure") setError(String(squashAtomCommandFailure(result)));
    else if (result.value.skipped > 0)
      setError(gt`Some notes changed again after Dream, so they were left as they are.`);
  };
  const changedNotes = (
    <ul className="space-y-1">
      {changes.map((change) => (
        <li key={change.changeId} className="wrap-anywhere">
          <span className="text-muted-foreground">{m(dreamChangeActions[change.action])}</span>{" "}
          {change.title}
          {change.undone && <span className="text-muted-foreground"> · {gt`Undone`}</span>}
        </li>
      ))}
    </ul>
  );
  return (
    <section aria-label={gt`Changes Dream made`} className="space-y-2 border-b pb-5 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p role="status" className="font-medium">
          {pending.length > 0 ? dreamChangesLabel(pending.length, m) : gt`Undone`}
        </p>
        {pending.length > 0 ? (
          <Button
            variant="outline"
            size="sm-multiline"
            disabled={!canUndo || busy}
            onClick={() => void run()}
          >
            {gt`Undo saved changes`}
          </Button>
        ) : null}
      </div>
      {changes.length > 1 ? (
        <DreamDetails label={gt`Changed notes`}>{changedNotes}</DreamDetails>
      ) : (
        changedNotes
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function DreamSources({
  thread,
  sources,
}: {
  thread: ScopedThreadRef;
  sources: ForkDreamSuggestion["sources"];
}) {
  const gt = useGT();
  return (
    <>
      {sources.map((source) => (
        <blockquote
          key={source.threadId + "/" + source.messageId}
          className="space-y-1 border-s-2 ps-3"
        >
          <p className="whitespace-pre-wrap wrap-anywhere">{source.text}</p>
          <Link
            className={linkClass}
            to="/$environmentId/$threadId"
            params={{ environmentId: thread.environmentId, threadId: source.threadId }}
            state={{ dreamReviewOrigin: thread.threadId }}
            hash={new URLSearchParams({
              message: source.messageId,
              dream: thread.threadId,
            }).toString()}
            hashScrollIntoView={false}
          >
            {gt`Open source message`} <ArrowUpRightIcon aria-hidden className="size-3.5" />
          </Link>
        </blockquote>
      ))}
    </>
  );
}
