import { useAtomValue } from "@effect/atom-react";
import {
  dreamChangeActions,
  dreamChangesLabel,
  dreamDecisions,
  dreamEditStatuses,
  dreamMemoryKinds,
  dreamResultLabel,
  dreamReviewNote,
  dreamSuggestionsLabel,
} from "@t3tools/client-runtime/state/fork-memory";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  ForkDreamEdit,
  ForkDreamReview as ForkDreamReviewData,
  ForkDreamSuggestion,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";
import { useEnvironment } from "../../state/environments";
import { useProjects } from "../../state/entities";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { forkMemory } from "../../state/forkMemory";
import { useEnvironmentQuery } from "../../state/query";
import { isThreadRoutePathname } from "../../threadRoutes";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";

declare module "@tanstack/react-router" {
  interface HistoryState {
    dreamReviewOrigin?: string;
  }
}

const linkClass =
  "inline-flex items-center gap-1 pointer-coarse:min-h-11 text-sm font-medium underline decoration-muted-foreground/50 underline-offset-4 hover:text-primary";

function DreamDetails({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details>
      <summary className="w-fit cursor-pointer py-1 text-sm font-medium text-primary pointer-coarse:min-h-11">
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

export function ForkDreamResults({ thread }: { thread: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const canRead = useAtomValue(forkMemory.dreamResults.permissionAtom(thread.environmentId));
  const projects = useProjects();
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(thread.environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const { data, refresh } = useEnvironmentQuery(
    canRead
      ? forkMemory.dreamResults.query({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId },
        })
      : null,
  );
  useDreamRefresh(data?.some((result) => result.state === "running") ?? false, refresh);
  const [limit, setLimit] = useState(20);
  if (!canRead || !data?.length) return null;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const results = data.slice(0, limit).map((result) => {
    const provider = providers.find((entry) => entry.instanceId === result.instanceId);
    const scope = result.main
      ? gt`Main`
      : projects.find((p) => p.environmentId === thread.environmentId && p.id === result.projectId)
          ?.title;
    return (
      <Link
        key={result.threadId}
        className={`${linkClass} flex-wrap`}
        to="/$environmentId/$threadId"
        params={{ environmentId: thread.environmentId, threadId: result.threadId }}
        hash={result.state === "legacy" ? "" : "dream-review"}
        hashScrollIntoView={false}
      >
        <span>{dreamResultLabel(result, m)}</span>
        <span className="text-xs font-normal text-muted-foreground">
          {[scope, provider ? resolveProviderInstanceDisplayName(provider) : result.instanceId]
            .filter(Boolean)
            .join(" · ")}
        </span>
        <time
          className="whitespace-nowrap text-xs font-normal text-muted-foreground"
          dateTime={result.completedAt}
        >
          {date.format(new Date(result.completedAt))}
        </time>
      </Link>
    );
  });
  return (
    <div className="max-h-40 shrink-0 overflow-y-auto border-b border-border/60">
      <div className="chat-content-lane px-4 sm:px-0">
        <DreamDetails label={gt`Dream history`}>
          <div className="flex flex-col items-start gap-1">
            {results}
            {data.length > limit && (
              <Button variant="link" onClick={() => setLimit(limit + 20)}>{gt`Show more`}</Button>
            )}
          </div>
        </DreamDetails>
      </div>
    </div>
  );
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
            {review?.state === "ready" &&
              review.edits.map((edit) => (
                <DreamEdit key={edit.editId} thread={thread} edit={edit} />
              ))}
            {review?.state === "ready" &&
              review.suggestions.map((suggestion) => (
                <DreamSuggestion
                  key={suggestion.suggestionId}
                  thread={thread}
                  suggestion={suggestion}
                />
              ))}
            <Button variant="link" onClick={close}>
              {gt`View conversation`}
            </Button>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function MemoryWording({
  label,
  wording,
}: {
  label: string;
  wording: ForkDreamSuggestion["proposed"];
}) {
  const m = useMessages();
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-xs text-muted-foreground">
        {label} · {m(dreamMemoryKinds[wording.kind])}
      </p>
      <p className="whitespace-pre-wrap wrap-anywhere font-medium">{wording.title}</p>
      <p className="whitespace-pre-wrap wrap-anywhere">{wording.body}</p>
    </div>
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

export function DreamSuggestion({
  thread,
  suggestion,
  onDecision,
}: {
  onDecision?: () => void;
  thread: ScopedThreadRef;
  suggestion: ForkDreamSuggestion;
}) {
  const gt = useGT();
  const m = useMessages();
  const decide = useAtomCommand(forkMemory.decideDream);
  const canDecide = useAtomValue(forkMemory.decideDream.permissionAtom(thread.environmentId));
  const canUndo = useEnvironment(thread.environmentId)?.serverConfig?.environment.capabilities
    .forkDreamInbox;
  const { busy, confirmed, error } = useAtomValue(
    forkMemory.dreamDecisionState(thread, suggestion.suggestionId),
  );
  const status =
    suggestion.status === "saved" || suggestion.status === "kept"
      ? suggestion.status
      : (confirmed ?? suggestion.status);
  const choose = (decision: "save" | "keep" | "undo") => {
    onDecision?.();
    return decide({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, suggestionId: suggestion.suggestionId, decision },
    });
  };
  const wording =
    suggestion.action === "retire"
      ? (suggestion.original ?? suggestion.proposed)
      : suggestion.proposed;
  const statusLabel =
    suggestion.action === "retire" && status === "saved" ? gt`Archived` : m(dreamDecisions[status]);
  return (
    <section aria-label={suggestion.proposed.title} className="space-y-3 border-b pb-5 text-sm">
      <p role="status" className="text-xs text-muted-foreground">
        {statusLabel}
      </p>
      {suggestion.original && suggestion.action === "update" && (
        <div className="text-muted-foreground">
          <MemoryWording label={gt`Current wording`} wording={suggestion.original} />
        </div>
      )}
      <MemoryWording
        label={suggestion.action === "retire" ? gt`Archive` : gt`Suggested wording`}
        wording={wording}
      />
      {status === "stale" && <p>{gt`This note changed since Dream reviewed it.`}</p>}
      {error && <p role="alert">{error}</p>}
      {canUndo && (status === "saved" || status === "kept") && (
        <Button
          variant="outline"
          size="sm"
          disabled={busy || !canDecide}
          onClick={() => void choose("undo")}
        >{gt`Undo`}</Button>
      )}
      {(status === "pending" || status === "stale") && (
        <div className="flex flex-wrap gap-2">
          {status === "pending" && (
            <Button
              size="multiline"
              disabled={!canDecide || busy}
              onClick={() => void choose("save")}
            >
              {suggestion.action === "retire" ? gt`Archive` : gt`Save note`}
            </Button>
          )}
          <Button
            variant="outline"
            size="multiline"
            disabled={!canDecide || busy}
            onClick={() => void choose("keep")}
          >
            {gt`Keep as is`}
          </Button>
        </div>
      )}
      <DreamDetails label={gt`Wording, reason and sources`}>
        <p className="font-medium">{gt`Reason`}</p>
        <p className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">
          {suggestion.reason}
        </p>
        <p className="font-medium">{gt`Source messages`}</p>
        <DreamSources thread={thread} sources={suggestion.sources} />
      </DreamDetails>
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

export function DreamEdit({ thread, edit }: { thread: ScopedThreadRef; edit: ForkDreamEdit }) {
  const gt = useGT();
  const m = useMessages();
  const decide = useAtomCommand(forkMemory.decideDream);
  const canDecide = useAtomValue(forkMemory.decideDream.permissionAtom(thread.environmentId));
  const { busy, error } = useAtomValue(forkMemory.dreamDecisionState(thread, edit.editId));
  const choose = (decision: "branch" | "keep") =>
    decide({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, suggestionId: edit.editId, decision },
    });
  return (
    <section aria-label={edit.path} className="space-y-3 border-b pb-5 text-sm">
      <p className="wrap-anywhere font-medium">
        {edit.find === "" ? gt`Add to ${{ path: edit.path }}` : gt`Edit ${{ path: edit.path }}`}
      </p>
      <p role="status" className="text-xs text-muted-foreground">
        {m(dreamEditStatuses[edit.status])}
      </p>
      {edit.branchThreadId && (
        <Link
          className={linkClass}
          to="/$environmentId/$threadId"
          params={{ environmentId: thread.environmentId, threadId: edit.branchThreadId }}
        >
          {gt`Open branch thread`} <ArrowUpRightIcon aria-hidden className="size-3.5" />
        </Link>
      )}
      {edit.find && (
        <pre className="whitespace-pre-wrap wrap-anywhere text-muted-foreground line-through">
          {edit.find}
        </pre>
      )}
      <pre className="whitespace-pre-wrap wrap-anywhere">{edit.replace}</pre>
      {error && <p role="alert">{error}</p>}
      {edit.status === "pending" && (
        <div className="flex flex-wrap gap-2">
          <Button
            size="multiline"
            disabled={!canDecide || busy}
            onClick={() => void choose("branch")}
          >
            {gt`Open as branch`}
          </Button>
          <Button
            variant="outline"
            size="multiline"
            disabled={!canDecide || busy}
            onClick={() => void choose("keep")}
          >
            {gt`Keep as is`}
          </Button>
        </div>
      )}
      <DreamDetails label={gt`Edit, reason and sources`}>
        <p className="font-medium">{gt`Reason`}</p>
        <p className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">{edit.reason}</p>
        <DreamSources thread={thread} sources={edit.sources} />
      </DreamDetails>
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
