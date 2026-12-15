import { useAtomValue, useAtomSet } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  CommandId,
  MAIN_COORDINATOR_MEMORY_SCOPE,
  type EnvironmentId,
  type ForkDreamResult,
  type ForkMemoryIndexEntry,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  dreamResultLabel,
  dreamReviewNote,
  dreamSuggestionsLabel,
} from "@t3tools/client-runtime/state/fork-memory";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT, useLocale, useMessages } from "gt-react";
import { useState } from "react";
import { randomUUID } from "../../lib/utils";
import { forkMemory } from "../../state/forkMemory";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  DreamChanges,
  DreamEdit,
  DreamSuggestion,
  ReviewSettingsLink,
  useDreamRefresh,
} from "./ForkDreamReview";

interface Comparison {
  main: ForkMemoryIndexEntry;
  decision: NonNullable<ForkMemoryIndexEntry["newerDecision"]>;
}

function DecisionComparison({
  main,
  decision,
  environmentId,
  project,
}: Comparison & { environmentId: EnvironmentId; project: string }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canSave = useAtomValue(forkMemory.save.permissionAtom(environmentId));
  const save = useAtomCommand(forkMemory.save);
  const changed = useAtomSet(forkMemory.changes(environmentId));
  const current = useEnvironmentQuery(
    open
      ? forkMemory.get({ environmentId, input: { id: main.id, projectId: main.projectId } })
      : null,
  );
  const candidate = useEnvironmentQuery(
    open
      ? forkMemory.get({ environmentId, input: { id: decision.id, projectId: decision.projectId } })
      : null,
  );
  const a = current.data;
  const b = candidate.data;
  const ready =
    a &&
    b &&
    a.revision === main.revision &&
    b.revision === decision.revision &&
    !a.flagged &&
    !b.flagged;
  const choose = async (replace: boolean) => {
    if (!ready || busy || !canSave) return;
    setBusy(true);
    const chosen = replace ? b : a;
    const result = await save({
      environmentId,
      input: {
        projectId: MAIN_COORDINATOR_MEMORY_SCOPE,
        id: main.id,
        commandId: CommandId.make(randomUUID()),
        expectedRevision: main.revision,
        reviewedDecision: decision,
        title: chosen.title,
        kind: chosen.kind,
        body: chosen.body,
        reason: replace
          ? gt`Updated Main from a project decision.`
          : gt`Kept Main’s note after comparing a project decision.`,
        sources: replace ? [] : a.sources,
        ...(!replace &&
          a.citations && { citations: a.citations.map(({ text: _text, ...ref }) => ref) }),
      },
    });
    if (result._tag === "Failure") {
      setError(String(squashAtomCommandFailure(result)));
      setBusy(false);
    } else changed((count) => count + 1);
  };
  return (
    <details
      className="rounded-lg border text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="min-h-11 cursor-pointer px-3 py-3 font-medium wrap-anywhere">
        {main.title}{" "}
        <span className="text-muted-foreground font-normal">
          · {gt`Newer project decision`} · {project}
        </span>
      </summary>
      {open && (
        <div className="space-y-3 px-3 pb-3">
          {ready && (
            <>
              <div className="grid gap-4 md:grid-cols-2">
                {[a, b].map((note) => (
                  <div key={note.projectId} className="min-w-0 space-y-1 wrap-anywhere">
                    <p className="text-xs text-muted-foreground">
                      {note === a ? gt`Main` : project}
                    </p>
                    <p className="font-medium">{note.title}</p>
                    <p className="whitespace-pre-wrap">{note.body}</p>
                  </div>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">{gt`Replacing Main’s note shares the project wording across projects. The project note stays as it is.`}</p>
              {canSave && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    disabled={busy}
                    variant="outline"
                    onClick={() => void choose(false)}
                  >{gt`Keep Main’s note`}</Button>
                  <Button
                    disabled={busy}
                    variant="outline"
                    onClick={() => void choose(true)}
                  >{gt`Replace Main’s note`}</Button>
                </div>
              )}
            </>
          )}
          {error || (!ready && !current.isPending && !candidate.isPending) ? (
            <div role="alert">
              {error ?? current.error ?? candidate.error ?? gt`A note changed.`}{" "}
              <Button
                variant="link"
                onClick={() => {
                  setError(null);
                  changed((count) => count + 1);
                }}
              >{gt`Refresh`}</Button>
            </div>
          ) : (
            !ready && <p role="status">{gt`Loading review…`}</p>
          )}
        </div>
      )}
    </details>
  );
}

export function MemoryReviews({
  environmentId,
  rows,
  comparisons,
  activity,
  scope,
  scopeLabel,
}: {
  environmentId: EnvironmentId;
  rows: ReadonlyArray<ForkDreamResult>;
  comparisons: ReadonlyArray<Comparison>;
  activity: boolean;
  scope: ProjectId | null | undefined;
  scopeLabel: (ref: { environmentId: EnvironmentId; projectId: ProjectId | null }) => string;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const start = useAtomCommand(forkMemory.startDream);
  const allowed = useAtomValue(forkMemory.startDream.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ThreadId | null>(null);
  const [limit, setLimit] = useState(15);
  const queue = rows.filter((row) => row.state === "running" || (row.pendingCount ?? 0) > 0);
  const shown = activity ? rows : queue;
  const active = selected ?? (activity ? null : queue[0]?.threadId);
  const run = async (projectId: ProjectId) => {
    if (!allowed || busy) return;
    setBusy(true);
    setError(null);
    const result = await start({
      environmentId,
      input: { projectId, commandId: CommandId.make(randomUUID()) },
    });
    setBusy(false);
    if (result._tag === "Success") setSelected(result.value.threadId);
    else setError(String(squashAtomCommandFailure(result)));
  };
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const current = rows.find((row) => row.threadId === active);
  const title = (row: ForkDreamResult) => {
    const provider = providers.find((p) => p.instanceId === row.instanceId);
    return [
      scopeLabel({
        environmentId,
        projectId: row.main ? MAIN_COORDINATOR_MEMORY_SCOPE : row.projectId,
      }),
      provider ? resolveProviderInstanceDisplayName(provider) : row.instanceId,
      row.model,
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const rest = shown.filter((row) => row.threadId !== active);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-sm font-medium">
          {activity ? gt`Dream history` : gt`Review suggestions`}
        </h3>
        {scope ? (
          <Button
            variant="outline"
            disabled={busy || !allowed || queue.some((row) => row.state === "running")}
            onClick={() => void run(scope)}
          >{gt`Review now`}</Button>
        ) : (
          (activity || !comparisons.length) && (
            <span className="text-xs text-muted-foreground">{gt`Choose Main or a project to start a review.`}</span>
          )
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!activity &&
        comparisons.map(({ main, decision }) => (
          <DecisionComparison
            key={JSON.stringify([main.id, main.revision, decision])}
            environmentId={environmentId}
            main={main}
            decision={decision}
            project={scopeLabel({ environmentId, projectId: decision.projectId })}
          />
        ))}
      {active ? (
        <div className="space-y-4">
          {current && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
              <span className="wrap-anywhere">{title(current)}</span>
              <time className="text-xs tabular-nums" dateTime={current.completedAt}>
                {date.format(new Date(current.completedAt))}
              </time>
            </div>
          )}
          <ReviewPanel
            key={active}
            thread={{ environmentId, threadId: active }}
            onDecision={() => setSelected(active)}
            retry={run}
            disabled={!allowed || busy}
          />
          {selected && (
            <Button variant="link" onClick={() => setSelected(null)}>
              {activity ? gt`Dream history` : gt`Back to queue`}
            </Button>
          )}
        </div>
      ) : !shown.length && (activity || !comparisons.length) ? (
        <p role="status" className="text-sm text-muted-foreground">
          {activity ? gt`No reviews yet.` : gt`No suggestions waiting for review.`}
        </p>
      ) : null}
      <div className="divide-y divide-border/60">
        {rest.slice(0, limit).map((row) => (
          <button
            type="button"
            className="flex min-h-11 w-full flex-wrap items-center justify-between gap-2 rounded-md px-2 py-3 text-start text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            key={row.threadId}
            onClick={() => setSelected(row.threadId)}
          >
            <span className="min-w-0">
              <span className="block font-medium">{dreamResultLabel(row, m)}</span>
              <span className="block text-xs wrap-anywhere text-muted-foreground">
                {title(row)}
              </span>
            </span>
            <time className="text-xs text-muted-foreground tabular-nums" dateTime={row.completedAt}>
              {date.format(new Date(row.completedAt))}
            </time>
          </button>
        ))}
        {rest.length > limit && (
          <Button variant="link" onClick={() => setLimit(limit + 15)}>{gt`Show more`}</Button>
        )}
      </div>
    </div>
  );
}

function ReviewPanel({
  thread,
  retry,
  onDecision,
  disabled,
}: {
  thread: ScopedThreadRef;
  onDecision: () => void;
  retry: (scope: ProjectId) => Promise<void>;
  disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const canRead = useAtomValue(forkMemory.dreamReview.permissionAtom(thread.environmentId));
  const query = useEnvironmentQuery(
    canRead
      ? forkMemory.dreamReview.query({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId },
        })
      : null,
  );
  const review = query.data;
  useDreamRefresh(review?.state === "running", query.refresh);
  if (query.error)
    return (
      <div role="alert">
        {query.error}
        <Button variant="outline" onClick={query.refresh}>{gt`Retry`}</Button>
      </div>
    );
  if (!review)
    return (
      <p role="status">
        {query.isPending
          ? gt`Loading review…`
          : gt`Review details are unavailable. See the conversation.`}
      </p>
    );
  const pending = review.suggestions.filter((s) => s.status === "pending");
  const edits = review.edits.filter((e) => e.status === "pending");
  const count = pending.length + edits.length;
  const previous = review.suggestions.filter((s) => s.status !== "pending");
  const finishedEdits = review.edits.filter((e) => e.status !== "pending");
  const note = dreamReviewNote(review, m);
  return (
    <section className="max-w-prose space-y-4 text-sm">
      {note && <p role="status">{note}</p>}
      {review.state === "incomplete" && (
        <div className="flex items-center gap-3">
          <Button
            variant="outline"
            disabled={disabled}
            onClick={() =>
              void retry(review.main ? MAIN_COORDINATOR_MEMORY_SCOPE : review.projectId)
            }
          >{gt`Retry`}</Button>
          <ReviewSettingsLink thread={thread} signIn={review.failure === "sign-in"} />
        </div>
      )}
      {review.changes.length > 0 && <DreamChanges thread={thread} changes={review.changes} />}
      {count > 0 && (
        <p role="status" className="font-medium tabular-nums">
          {dreamSuggestionsLabel(count, m)}
        </p>
      )}
      {pending[0] ? (
        <DreamSuggestion
          onDecision={onDecision}
          key={pending[0].suggestionId}
          thread={thread}
          suggestion={pending[0]}
        />
      ) : edits[0] ? (
        <DreamEdit key={edits[0].editId} thread={thread} edit={edits[0]} />
      ) : null}
      {previous.map((item) => (
        <details key={item.suggestionId} className="group">
          <summary className="min-h-11 cursor-pointer py-3 font-medium">
            {item.proposed.title} ·{" "}
            {item.status === "kept"
              ? gt`Unchanged`
              : item.status === "stale"
                ? gt`Out of date`
                : item.action === "retire"
                  ? gt`Archived`
                  : gt`Saved`}
          </summary>
          <DreamSuggestion thread={thread} suggestion={item} />
        </details>
      ))}
      {finishedEdits.map((edit) => (
        <DreamEdit key={edit.editId} thread={thread} edit={edit} />
      ))}
      <Link
        className="inline-flex min-h-11 items-center text-muted-foreground underline underline-offset-4"
        to="/$environmentId/$threadId"
        params={thread}
      >{gt`View conversation`}</Link>
    </section>
  );
}
