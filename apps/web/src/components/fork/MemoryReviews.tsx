import {
  MAIN_COORDINATOR_MEMORY_SCOPE,
  type ForkMemoryIndexEntry,
} from "@t3tools/contracts/forkMemory";
import { type ForkDreamResult } from "@t3tools/contracts/forkDream";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  CommandId,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { useAtomValue, useAtomSet } from "@effect/atom-react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  dreamResultLabel,
  dreamReviewNote,
  dreamSuggestionsLabel,
} from "@t3tools/client-runtime/state/fork-memory";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT, useLocale, useMessages } from "gt-react";
import { useState } from "react";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  ChevronRightIcon,
  HistoryIcon,
  MoonStarIcon,
} from "lucide-react";
import { useProjects } from "../../state/entities";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { randomUUID } from "../../lib/utils";
import { forkMemory } from "../../state/forkMemory";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  DreamChanges,
  DreamItems,
  type DreamQueueControls,
  ReviewSettingsLink,
  useDreamRefresh,
} from "./ForkDreamReview";
import { IDLE_REQUEST, type RequestState } from "./requestState";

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
  const [request, setRequest] = useState<RequestState | { readonly status: "saved" }>(IDLE_REQUEST);
  const busy = request.status === "running" || request.status === "saved";
  const error = request.status === "failed" ? request.error : null;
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
    setRequest({ status: "running" });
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
      setRequest({ status: "failed", error: String(squashAtomCommandFailure(result)) });
      return;
    }
    setRequest({ status: "saved" });
    changed((count) => count + 1);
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
                  setRequest(IDLE_REQUEST);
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

function pendingCount(row: ForkDreamResult) {
  return row.state === "ready" ? (row.pendingCount ?? row.suggestionCount) : 0;
}

function reviewScope(row: ForkDreamResult) {
  return row.main ? MAIN_COORDINATOR_MEMORY_SCOPE : row.projectId;
}

export function DreamToolbar({ thread }: { thread: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const open = useLocation({
    select: (location) => location.state.dreamPanel?.threadId === thread.threadId,
  });
  const [activity, setActivity] = useState(false);
  const canRead = useAtomValue(forkMemory.dreamResults.permissionAtom(thread.environmentId));
  const { data, refresh } = useEnvironmentQuery(
    canRead
      ? forkMemory.dreamResults.query({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId },
        })
      : null,
  );
  useDreamRefresh(data?.some((r) => r.state === "running") ?? false, refresh);
  if (!canRead || !data?.length) return null;
  const count = data.reduce((total, row) => total + pendingCount(row), 0);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setActivity(false);
        void navigate({
          replace: true,
          resetScroll: false,
          search: true,
          hash: true,
          state: (state) => ({ ...state, dreamPanel: next ? { threadId: thread.threadId } : null }),
        });
      }}
    >
      <PopoverTrigger
        render={<Button variant="ghost" size="sm-touch" />}
        aria-label={count ? `${gt`Dream`} · ${dreamSuggestionsLabel(count, m)}` : gt`Dream`}
      >
        <MoonStarIcon aria-hidden className={count ? "text-primary" : "text-muted-foreground"} />
        <span className="hidden sm:inline">{gt`Dream`}</span>
        {count > 0 && (
          <span className="min-w-5 rounded-full bg-primary/10 px-1.5 text-center text-xs leading-5 font-medium text-primary tabular-nums">
            {count}
          </span>
        )}
      </PopoverTrigger>
      <PopoverPopup align="end" width="xl" padding="none" touchBackdrop aria-label={gt`Dream`}>
        <DreamPanel
          environmentId={thread.environmentId}
          rows={data}
          activity={activity}
          toggle={() => setActivity(!activity)}
        />
      </PopoverPopup>
    </Popover>
  );
}

function DreamPanel({
  environmentId,
  rows,
  activity,
  toggle,
}: {
  environmentId: EnvironmentId;
  rows: readonly ForkDreamResult[];
  activity: boolean;
  toggle: () => void;
}) {
  const gt = useGT();
  const projects = useProjects();
  const scopeLabel = ({ projectId }: { projectId: ProjectId | null }) =>
    projectId === MAIN_COORDINATOR_MEMORY_SCOPE
      ? gt`Main`
      : (projects.find((p) => p.environmentId === environmentId && p.id === projectId)?.title ??
        gt`Unknown project`);
  return (
    <div className="p-3">
      <MemoryReviews
        key={String(activity)}
        environmentId={environmentId}
        rows={rows}
        activity={activity}
        comparisons={[]}
        scope={undefined}
        scopeLabel={scopeLabel}
        panel={{ toggleActivity: toggle }}
      />
    </div>
  );
}

export function MemoryReviews({
  environmentId,
  rows,
  comparisons,
  activity,
  scope,
  scopeLabel,
  panel,
}: {
  panel?: { toggleActivity: () => void };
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
  const [limit, setLimit] = useState(activity ? 15 : 4);
  const source = useLocation({ select: (location) => panel && location.state.dreamPanel?.source });
  const [focused, setFocused] = useState<ThreadId | undefined>(source?.review);
  const [recent, setRecent] = useState<ThreadId>();
  const queue = rows.filter(
    (row) => row.state === "running" || pendingCount(row) > 0 || row.threadId === recent,
  );
  const visible = Math.max(limit, queue.findIndex((row) => row.threadId === focused) + 1);
  const active =
    queue.find((row) => row.threadId === focused) ?? queue.find((row) => pendingCount(row) > 0);
  const group =
    queue[0] && queue.every((row) => reviewScope(row) === reviewScope(queue[0]!))
      ? scopeLabel({ environmentId, projectId: reviewScope(queue[0]) })
      : null;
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
  const current = rows.find((row) => row.threadId === selected);
  const metadata = (row: ForkDreamResult, withScope: boolean) => {
    const provider = providers.find((p) => p.instanceId === row.instanceId);
    const title = [
      withScope && scopeLabel({ environmentId, projectId: reviewScope(row) }),
      provider ? resolveProviderInstanceDisplayName(provider) : row.instanceId,
      row.model,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="min-w-0 wrap-anywhere">{title}</span>
        <time className="tabular-nums" dateTime={row.completedAt}>
          {date.format(new Date(row.completedAt))}
        </time>
      </span>
    );
  };
  return (
    <div className={panel ? "space-y-1" : "space-y-4"}>
      <div
        className={
          panel
            ? "flex min-h-10 items-center justify-between gap-2 ps-2"
            : "flex flex-wrap items-center justify-between gap-3"
        }
      >
        <h3 className="min-w-0 text-sm font-medium wrap-anywhere">
          {activity
            ? gt`Dream history`
            : panel && group
              ? gt`Suggestions for ${{ scope: group }}`
              : gt`Review suggestions`}
        </h3>
        {panel ? (
          <Button variant="ghost" size="sm-touch" onClick={panel.toggleActivity}>
            {activity ? (
              <>
                <ArrowLeftIcon aria-hidden />
                {gt`Review`}
              </>
            ) : (
              <>
                <HistoryIcon aria-hidden />
                {gt`Activity`}
              </>
            )}
          </Button>
        ) : scope ? (
          <Button
            variant="outline"
            disabled={busy || !allowed || queue.some((row) => row.state === "running")}
            onClick={() => void run(scope)}
          >{gt`Review now`}</Button>
        ) : (
          (activity || (!comparisons.length && !queue.length)) && (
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
      {selected ? (
        <div className="space-y-3">
          <Button variant="ghost" size="sm-touch" onClick={() => setSelected(null)}>
            <ArrowLeftIcon aria-hidden />
            {activity ? gt`Dream history` : gt`Back to queue`}
          </Button>
          {current && metadata(current, true)}
          <ReviewPanel
            key={selected}
            thread={{ environmentId, threadId: selected }}
            retry={run}
            disabled={!allowed || busy}
          />
        </div>
      ) : activity ? (
        <div className="divide-y divide-border/60">
          {!rows.length && (
            <p role="status" className="text-sm text-muted-foreground">{gt`No reviews yet.`}</p>
          )}
          {rows.slice(0, limit).map((row) => {
            const content = (
              <>
                <span className="min-w-0 flex-1 space-y-1">
                  <span className="block font-medium">{dreamResultLabel(row, m)}</span>
                  {metadata(row, true)}
                </span>
                {panel ? (
                  <ArrowUpRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                )}
              </>
            );
            const className =
              "flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-md px-2 py-3 text-start text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
            return panel ? (
              <Link
                key={row.threadId}
                className={className}
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId: row.threadId }}
                hash={row.state === "legacy" ? "" : "dream-review"}
                hashScrollIntoView={false}
              >
                {content}
              </Link>
            ) : (
              <button
                key={row.threadId}
                type="button"
                className={className}
                onClick={() => setSelected(row.threadId)}
              >
                {content}
              </button>
            );
          })}
          {rows.length > limit && (
            <Button variant="link" onClick={() => setLimit(limit + 15)}>{gt`Show more`}</Button>
          )}
        </div>
      ) : (
        <div className="divide-y divide-border/60">
          {!queue.length && !comparisons.length && (
            <p
              role="status"
              className="px-2 py-3 text-sm text-muted-foreground"
            >{gt`No suggestions waiting for review.`}</p>
          )}
          {queue.slice(0, visible).map((row) => (
            <div key={row.threadId}>
              {(!panel || !group) && (
                <h4 className="px-2 pt-3 pb-1 text-xs font-medium wrap-anywhere text-muted-foreground">
                  {scopeLabel({ environmentId, projectId: reviewScope(row) })}
                </h4>
              )}
              <ReviewPanel
                thread={{ environmentId, threadId: row.threadId }}
                retry={run}
                disabled={!allowed || busy}
                queue={{
                  initialItem: row.threadId === source?.review ? source.item : undefined,
                  active: row.threadId === active?.threadId,
                  metadata: metadata(row, false),
                  activate: () => setFocused(row.threadId),
                  pin: () => setRecent(row.threadId),
                  advance: () => setFocused(undefined),
                }}
              />
            </div>
          ))}
          {queue.length > visible && (
            <Button variant="link" onClick={() => setLimit(visible + 4)}>{gt`Show more`}</Button>
          )}
        </div>
      )}
    </div>
  );
}

function ReviewPanel({
  thread,
  retry,
  queue,
  disabled,
}: {
  thread: ScopedThreadRef;
  queue?: DreamQueueControls;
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
  const note = dreamReviewNote(review, m);
  return (
    <section className="text-sm">
      {note && (
        <p className="px-2 py-3 text-muted-foreground" role="status">
          {note}
        </p>
      )}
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
      {!queue && review.changes.length > 0 && (
        <DreamChanges thread={thread} changes={review.changes} />
      )}
      <DreamItems thread={thread} review={review} queue={queue} />
      {!queue && (
        <Link
          className="inline-flex min-h-11 items-center text-muted-foreground underline underline-offset-4"
          to="/$environmentId/$threadId"
          params={thread}
        >{gt`View conversation`}</Link>
      )}
    </section>
  );
}
