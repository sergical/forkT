import {
  MAIN_COORDINATOR_MEMORY_SCOPE,
  type ForkMemory,
  type ForkMemoryChange,
} from "@t3tools/contracts/forkMemory";
import { CommandId, EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { randomUUID } from "../../lib/utils";
import { Link, useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useId, useRef, useState } from "react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { dreamChangeActions } from "@t3tools/client-runtime/state/fork-memory";
import { forkMemory } from "../../state/forkMemory";
import { useDreamRefresh } from "./ForkDreamReview";
import { IDLE_REQUEST, type RequestState } from "./requestState";
import { MemoryReviews } from "./MemoryReviews";
import { ForkMemorySettings } from "../settings/ForkMemorySettings";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentLookups } from "../CommandPaletteLookups";
import {
  groupMemoryEntries,
  memoryDetailSearch,
  memoryRefFromSearch,
  memoryRefKey,
  type MemoryRef,
} from "./memories.logic";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Select, SelectTrigger, SelectValue, SelectPopup, SelectItem } from "../ui/select";
import { ScrollArea } from "../ui/scroll-area";

declare module "@tanstack/react-router" {
  interface HistoryState {
    memoriesReset?: number;
  }
}

export function ForkPage() {
  const reset = useLocation({ select: (location) => location.state.memoriesReset });
  return <MemoriesPage key={reset ?? 0} />;
}

function MemoriesPage() {
  const gt = useGT();
  const search = useSearch({ from: "/_chat/settings/memories" });
  const navigate = useNavigate();
  const selected = memoryRefFromSearch(search);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const draft = useRef<HTMLDivElement>(null);
  const { environments } = useEnvironments();
  const { projectEnvironmentLocationById } = useEnvironmentLookups();
  const projects = useProjects();
  const primary = usePrimaryEnvironmentId();
  const environmentId = search.environmentId ?? primary ?? environments[0]?.environmentId;
  // The delayed search names its machine, so it never runs on the next one.
  const searchPrefix = `${environmentId}:`;
  const delayedSearch = useDebouncedValue(searchPrefix + query.trim(), 200);
  const settledQuery = delayedSearch.startsWith(searchPrefix)
    ? delayedSearch.slice(searchPrefix.length)
    : "";
  const environment = environments.find((e) => e.environmentId === environmentId);
  const connected = environment?.connection.phase === "connected";
  const inbox = environment?.serverConfig?.environment.capabilities.forkDreamInbox === true;
  const hash = useLocation({ select: (location) => location.hash });
  const page = ["automatic-dreams", "automatic-memory-capture", "dream-model"].includes(hash)
    ? "settings"
    : hash === "review" || hash === "activity"
      ? hash
      : "saved";
  // The draft waits, hidden, while a saved memory or another tab is open.
  const writing = creating && selected === null && page === "saved";
  const [filter, setFilter] = useState<string>("all");
  // A search and a project filter belong to one machine; a draft names its own.
  const [browsedId, setBrowsedId] = useState(environmentId);
  if (browsedId !== environmentId) {
    setBrowsedId(environmentId);
    setQuery("");
    setFilter("all");
  }
  const canRead = useAtomValue(forkMemory.dreamResults.permissionAtom(environmentId ?? null));
  const results = useEnvironmentQuery(
    inbox && environmentId && connected && canRead
      ? forkMemory.dreamResults.query({ environmentId, input: {} })
      : null,
  );
  useDreamRefresh(results.data?.some((row) => row.state === "running") ?? false, results.refresh);
  const several = environments.length > 1;
  const environmentLabel = (environmentId: EnvironmentId) =>
    several ? (projectEnvironmentLocationById.get(environmentId)?.label ?? null) : null;
  const scopeLabel = (ref: Pick<MemoryRef, "environmentId" | "projectId">) => {
    const scope =
      ref.projectId === null
        ? gt`Personal`
        : ref.projectId === MAIN_COORDINATOR_MEMORY_SCOPE
          ? gt`Main coordinator`
          : (projects.find(
              (project) =>
                project.environmentId === ref.environmentId && project.id === ref.projectId,
            )?.title ?? gt`Unknown project`);
    const location = environmentLabel(ref.environmentId);
    return location === null ? scope : `${scope} · ${location}`;
  };
  const targets = environments
    .filter((e) => e.connection.phase === "connected")
    .flatMap((environment) => [
      { environmentId: environment.environmentId, projectId: null },
      { environmentId: environment.environmentId, projectId: MAIN_COORDINATOR_MEMORY_SCOPE },
      ...projects
        .filter(
          (project) =>
            project.environmentId === environment.environmentId && project.archivedAt == null,
        )
        .map((project) => ({ environmentId: environment.environmentId, projectId: project.id })),
    ]);
  const open = (ref: MemoryRef | null) => {
    void navigate({
      to: "/settings/memories",
      search: ref ? memoryDetailSearch(ref) : environmentId ? { environmentId } : {},
      state: true,
    });
  };
  const scopes = targets.filter((t) => t.environmentId === environmentId);
  const scope = scopes.find((t) => (t.projectId ?? "personal") === filter);
  const rows = (results.data ?? []).filter(
    (row) =>
      filter === "all" || (row.main ? MAIN_COORDINATOR_MEMORY_SCOPE : row.projectId) === filter,
  );
  const index = useEnvironmentQuery(
    inbox && environmentId && connected && canRead
      ? forkMemory.index({ environmentId, input: { query: "" } })
      : null,
  );
  const comparisons = (index.data ?? []).flatMap((note) =>
    note.newerDecision &&
    (filter === "all" ||
      filter === MAIN_COORDINATOR_MEMORY_SCOPE ||
      filter === note.newerDecision.projectId)
      ? [{ main: note, decision: note.newerDecision }]
      : [],
  );
  const pending =
    comparisons.length + rows.reduce((n, row) => n + (row.pendingCount ?? row.suggestionCount), 0);
  const pages = [
    { key: "saved", label: gt`Saved` },
    ...(inbox && canRead && filter !== "personal" ? [{ key: "review", label: gt`Review` }] : []),
    { key: "activity", label: gt`Activity` },
    { key: "settings", label: gt`Settings` },
  ];
  const go = (next: string, id = environmentId) => {
    void navigate({
      to: "/settings/memories",
      search: id ? { environmentId: id } : {},
      hash: next === "settings" ? "dream-model" : next === "saved" ? "" : next,
      state: true,
    });
  };
  return (
    <ScrollArea className="min-h-0 flex-1" observeContent>
      <div className="mx-auto w-full max-w-4xl p-4 sm:p-6">
        <section id="memories" className="space-y-5" aria-label={gt`Memories`}>
          <div className="flex min-h-9 items-center justify-between gap-2 sm:min-h-8">
            <h2 className="text-lg font-semibold">{gt`Memories`}</h2>
            {page === "saved" && !writing && (
              <Button
                disabled={!scopes.length}
                onClick={() => {
                  setCreating(true);
                  if (selected) go("saved");
                }}
              >{gt`New note`}</Button>
            )}
          </div>
          {creating && (
            <div ref={draft} hidden={!writing}>
              <NewMemory
                targets={targets}
                initial={scope ?? scopes[0]}
                scopeLabel={scopeLabel}
                onSaved={(ref) => {
                  setCreating(false);
                  // A slow save can finish after the user moved on to another memory.
                  if (draft.current?.hidden) return;
                  setFilter("all");
                  open(ref);
                }}
                onClose={() => setCreating(false)}
              />
            </div>
          )}
          {!writing && (
            <>
              <nav className="flex flex-wrap gap-x-4 border-b sm:gap-x-6" aria-label={gt`Memories`}>
                {pages.map((item) => (
                  <button
                    type="button"
                    key={item.key}
                    aria-pressed={page === item.key}
                    onClick={() => go(item.key)}
                    className="flex min-h-11 items-center gap-1.5 border-b-2 border-transparent text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:border-foreground aria-pressed:text-foreground"
                  >
                    {item.label}
                    {item.key === "review" && pending > 0 && (
                      <span className="min-w-5 rounded-md bg-muted px-1 text-xs tabular-nums">
                        {pending}
                      </span>
                    )}
                  </button>
                ))}
              </nav>
              {several && (
                <Select
                  value={environmentId}
                  onValueChange={(value) => {
                    if (value) go(page, value);
                  }}
                >
                  <SelectTrigger aria-label={gt`Environment`}>
                    <SelectValue>
                      {environmentId && (environmentLabel(environmentId) ?? environmentId)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {environments.map((e) => (
                      <SelectItem value={e.environmentId} key={e.environmentId}>
                        {environmentLabel(e.environmentId) ?? e.environmentId}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              )}
              {connected && page !== "settings" && (
                <Select
                  value={filter}
                  onValueChange={(value) => {
                    if (value) {
                      setFilter(value);
                      if (selected || (value === "personal" && page === "review")) go("saved");
                    }
                  }}
                >
                  <SelectTrigger aria-label={gt`Memory scope`}>
                    <SelectValue>
                      {filter === "all"
                        ? gt`All memories`
                        : scope
                          ? scopeLabel(scope)
                          : gt`Unavailable`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="all">{gt`All memories`}</SelectItem>
                    {scopes.map((t) => (
                      <SelectItem value={t.projectId ?? "personal"} key={t.projectId ?? "personal"}>
                        {scopeLabel(t)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              )}
              {!connected || !environmentId ? (
                <p role="status" className="text-sm text-muted-foreground">
                  {environment?.connection.phase === "connecting"
                    ? gt`Connecting…`
                    : gt`Connect an environment to see its memories.`}
                </p>
              ) : page === "settings" ? (
                <ForkMemorySettings
                  environmentId={environmentId}
                  supportsReviewerSelection={inbox}
                />
              ) : page === "saved" ? (
                <>
                  <Input
                    type="search"
                    aria-label={gt`Search memories`}
                    placeholder={gt`Search memories`}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    maxLength={500}
                  />
                  <div className="grid gap-6 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
                    <div className={selected ? "max-md:hidden" : ""}>
                      <EnvironmentMemories
                        key={JSON.stringify([environmentId, settledQuery, filter])}
                        environmentId={environmentId}
                        label={environmentLabel(environmentId)}
                        connected={connected}
                        query={settledQuery}
                        selected={selected}
                        filter={filter}
                      />
                    </div>
                    {selected ? (
                      <div className="min-w-0 space-y-2">
                        <p className="text-sm text-muted-foreground">{scopeLabel(selected)}</p>
                        <MemorySelection
                          key={memoryRefKey(selected)}
                          environmentId={selected.environmentId}
                          projectId={selected.projectId}
                          memoryId={selected.id}
                          onSaved={(saved) => open(saved === null ? null : selected)}
                          onClose={() => go("saved")}
                        />
                      </div>
                    ) : (
                      <p className="hidden text-sm text-muted-foreground md:block">
                        {filter === "personal"
                          ? gt`Personal preferences apply across projects on this environment.`
                          : filter === MAIN_COORDINATOR_MEMORY_SCOPE
                            ? gt`Main keeps its own cross-project notes.`
                            : filter === "all"
                              ? gt`Select a memory to see its sources and history.`
                              : gt`All threads and worktrees in this project share these notes.`}
                      </p>
                    )}
                  </div>
                </>
              ) : (
                <div className="space-y-5">
                  {page === "activity" && (
                    <AutomaticChanges environmentId={environmentId} filter={filter} />
                  )}
                  {canRead &&
                    inbox &&
                    filter !== "personal" &&
                    (results.error ? (
                      <p role="alert">{results.error}</p>
                    ) : results.data === null ? (
                      <p role="status">{gt`Loading review…`}</p>
                    ) : (
                      <MemoryReviews
                        key={JSON.stringify([page, environmentId, filter])}
                        environmentId={environmentId}
                        rows={rows}
                        comparisons={comparisons}
                        activity={page === "activity"}
                        scope={scope?.projectId}
                        scopeLabel={scopeLabel}
                      />
                    ))}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </ScrollArea>
  );
}

function EnvironmentMemories({
  environmentId,
  label,
  connected,
  query,
  selected,
  filter,
}: {
  environmentId: EnvironmentId;
  label: string | null;
  connected: boolean;
  query: string;
  selected: MemoryRef | null;
  filter: string;
}) {
  const gt = useGT();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const entries = useEnvironmentQuery(
    connected ? forkMemory.index({ environmentId, input: { query } }) : null,
  );
  const [limit, setLimit] = useState(50);
  const matches = (entries.data ?? []).filter(
    (entry) => filter === "all" || (entry.projectId ?? "personal") === filter,
  );
  const groups = groupMemoryEntries(matches.slice(0, limit), projects, gt`Main coordinator`);
  const body = !connected ? (
    <p className="text-sm text-muted-foreground">
      Unavailable while {label ?? "this environment"} is disconnected.
    </p>
  ) : entries.error ? (
    <p role="alert" className="text-sm">
      {entries.error}
    </p>
  ) : entries.data === null ? (
    <p className="text-sm text-muted-foreground">Loading memories…</p>
  ) : groups.length === 0 ? (
    <p className="text-sm text-muted-foreground">
      {query === ""
        ? "No memories yet. Agents save preferences and decisions here as you work."
        : "No memories match your search."}
    </p>
  ) : (
    groups.map((group) => (
      <section key={group.key} className="space-y-1" aria-label={group.title ?? "Personal"}>
        <h3 className="px-2 text-xs font-medium text-muted-foreground">
          {group.projectId === null ? "Personal" : (group.title ?? "Unknown project")}
          {group.unavailable === "archived" ? " · Archived" : null}
        </h3>
        {group.unavailable !== null ? (
          <p className="px-2 text-sm text-muted-foreground">
            {group.unavailable === "archived"
              ? "Unavailable while the project is archived."
              : "Unavailable: this project is not loaded here."}
          </p>
        ) : (
          <ul>
            {group.entries.map((entry) => {
              const ref = { environmentId, projectId: entry.projectId, id: entry.id };
              const current = selected !== null && memoryRefKey(selected) === memoryRefKey(ref);
              return (
                <li key={entry.id}>
                  <Link
                    to="/settings/memories"
                    search={memoryDetailSearch(ref)}
                    state={true}
                    aria-current={current ? "page" : undefined}
                    className="block min-h-11 truncate rounded-md px-2 py-3 text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-accent"
                  >
                    {entry.title}
                    {entry.newerDecision && <> · {gt`Newer project decision`}</>}
                    {entry.archived && <> · {gt`Archived`}</>}
                    {entry.flagged && <> · {gt`Code changed`}</>}
                    {entry.origin && (
                      <span className="ms-1.5 rounded bg-muted px-1 text-xs text-muted-foreground">
                        {gt`auto`}
                      </span>
                    )}
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    ))
  );
  return (
    <div className="space-y-4">
      {label === null ? null : <h2 className="text-sm font-medium">{label}</h2>}
      {body}
      {matches.length > limit && (
        <Button variant="outline" onClick={() => setLimit(limit + 50)}>{gt`Show more`}</Button>
      )}
    </div>
  );
}

function originLabel(gt: ReturnType<typeof useGT>, origin: NonNullable<ForkMemory["origin"]>) {
  switch (origin) {
    case "capture":
      return gt`Learned from a run`;
    case "dream":
      return gt`Dream`;
    case "expiry":
      return gt`Unused for 90 days`;
  }
}

/** The note's latest automatic change, undoable while it is still the current revision. */
function AutomaticChangeNotice({
  environmentId,
  memory,
  origin,
}: {
  environmentId: EnvironmentId;
  memory: ForkMemory;
  origin: NonNullable<ForkMemory["origin"]>;
}) {
  const gt = useGT();
  const changes = useEnvironmentQuery(
    forkMemory.automaticChanges({
      environmentId,
      input: { memory: { projectId: memory.projectId, id: memory.id } },
    }),
  );
  const undo = useAtomCommand(forkMemory.undo, { label: "undo memory change" });
  const canUndo = useAtomValue(forkMemory.undo.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = changes.data?.[0];
  const undoable =
    latest && !latest.undone && latest.toRevision === memory.revision ? latest : null;
  const run = async () => {
    if (!undoable) return;
    setBusy(true);
    setError(null);
    const result = await undo({
      environmentId,
      input: { batchId: undoable.batchId, changeId: undoable.changeId },
    });
    setBusy(false);
    if (result._tag === "Failure") setError(String(squashAtomCommandFailure(result)));
    else if (result.value.skipped > 0)
      setError(gt`This note changed again since, so it was left as it is.`);
  };
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
      <span>
        {gt`Last changed automatically:`} {originLabel(gt, origin)}
      </span>
      {undoable && (
        <Button variant="outline" size="sm" disabled={!canUndo || busy} onClick={() => void run()}>
          {gt`Undo`}
        </Button>
      )}
      {error && (
        <p role="alert" className="basis-full">
          {error}
        </p>
      )}
    </div>
  );
}

function AutomaticChanges({
  environmentId,
  filter,
}: {
  environmentId: EnvironmentId;
  filter: string;
}) {
  const gt = useGT();
  const changes = useEnvironmentQuery(forkMemory.automaticChanges({ environmentId, input: {} }));
  const recent = (changes.data ?? [])
    .filter((change) => filter === "all" || (change.projectId ?? "personal") === filter)
    .slice(0, 20);
  if (recent.length === 0) return null;
  return (
    <section className="space-y-1" aria-label={gt`Recent automatic changes`}>
      <h3 className="px-2 text-xs font-medium text-muted-foreground">
        {gt`Recent automatic changes`}
      </h3>
      <ul>
        {recent.map((change) => (
          <AutomaticChangeRow key={change.changeId} environmentId={environmentId} change={change} />
        ))}
      </ul>
    </section>
  );
}

function AutomaticChangeRow({
  environmentId,
  change,
}: {
  environmentId: EnvironmentId;
  change: ForkMemoryChange;
}) {
  const gt = useGT();
  const m = useMessages();
  const undo = useAtomCommand(forkMemory.undo, { label: "undo memory change" });
  const canUndo = useAtomValue(forkMemory.undo.permissionAtom(environmentId));
  const [request, setRequest] = useState(IDLE_REQUEST);
  const run = async () => {
    setRequest({ status: "running" });
    const result = await undo({
      environmentId,
      input: { batchId: change.batchId, changeId: change.changeId },
    });
    if (result._tag === "Failure")
      setRequest({ status: "failed", error: String(squashAtomCommandFailure(result)) });
    else if (result.value.skipped > 0)
      setRequest({
        status: "failed",
        error: gt`This note changed again since, so it was left as it is.`,
      });
    else setRequest(IDLE_REQUEST);
  };
  return (
    <li className="flex flex-wrap items-center gap-2 px-2 py-1 text-sm">
      <Link
        to="/settings/memories"
        search={memoryDetailSearch({
          environmentId,
          projectId: change.projectId,
          id: change.id,
        })}
        state={true}
        className="min-w-0 flex-1 truncate hover:underline"
      >
        {change.title}
      </Link>
      <span className="shrink-0 text-xs text-muted-foreground">
        {originLabel(gt, change.origin)} · {m(dreamChangeActions[change.action])}
      </span>
      {change.undone ? (
        <span className="shrink-0 text-xs text-muted-foreground">{gt`Undone`}</span>
      ) : (
        <Button
          variant="ghost"
          size="sm"
          disabled={!canUndo || request.status === "running"}
          onClick={() => void run()}
        >
          {gt`Undo`}
        </Button>
      )}
      {request.status === "failed" && !change.undone ? (
        <p role="alert" className="basis-full">
          {request.error}
        </p>
      ) : null}
    </li>
  );
}

function NewMemory({
  targets,
  initial,
  scopeLabel,
  onSaved,
  onClose,
}: {
  initial: Pick<MemoryRef, "environmentId" | "projectId"> | undefined;
  targets: ReadonlyArray<{ environmentId: EnvironmentId; projectId: ProjectId | null }>;
  scopeLabel: (ref: Pick<MemoryRef, "environmentId" | "projectId">) => string;
  onSaved: (ref: MemoryRef) => void;
  onClose: () => void;
}) {
  const keyOf = (target: (typeof targets)[number]) =>
    `${target.environmentId}/${target.projectId ?? "personal"}`;
  const gt = useGT();
  const [target, setTarget] = useState(initial);
  const [saving, setSaving] = useState(false);
  if (!target) return null;
  const available = targets.some((candidate) => keyOf(candidate) === keyOf(target));
  return (
    <div className="space-y-3">
      <div className="space-y-2 text-sm">
        <label htmlFor="memory-scope">{gt`Save to`}</label>
        <Select
          value={keyOf(target)}
          disabled={saving}
          onValueChange={(value) => {
            const next = targets.find((t) => keyOf(t) === value);
            if (next) setTarget(next);
          }}
        >
          <SelectTrigger id="memory-scope">
            <SelectValue>{scopeLabel(target)}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {targets.map((candidate) => (
              <SelectItem key={keyOf(candidate)} value={keyOf(candidate)}>
                {scopeLabel(candidate)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      {!available && (
        <p role="alert">{gt`The destination is offline. Reconnect or choose another destination to save this draft.`}</p>
      )}
      <MemoryEditor
        available={available}
        environmentId={target.environmentId}
        projectId={target.projectId}
        memory={null}
        onBusyChange={setSaving}
        onSaved={(saved) => {
          if (saved !== null) onSaved({ ...target, id: saved.id });
        }}
        onClose={onClose}
      />
    </div>
  );
}

function MemorySelection({
  environmentId,
  projectId,
  memoryId,
  onSaved,
  onClose,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  memoryId: string;
  onSaved: (saved: ForkMemory | null) => void;
  onClose: () => void;
}) {
  const { environments } = useEnvironments();
  const projects = useProjects();
  const available =
    environments.some(
      (environment) =>
        environment.environmentId === environmentId && environment.connection.phase === "connected",
    ) &&
    (projectId === null ||
      projectId === MAIN_COORDINATOR_MEMORY_SCOPE ||
      projects.some(
        (project) =>
          project.environmentId === environmentId &&
          project.id === projectId &&
          project.archivedAt == null,
      ));
  const query = useEnvironmentQuery(
    available ? forkMemory.get({ environmentId, input: { projectId, id: memoryId } }) : null,
  );
  if (!query.data)
    return (
      <p role={query.error ? "alert" : "status"} className="text-sm">
        {query.error ??
          (available && query.isPending
            ? "Loading memory…"
            : "This memory was removed or is not available.")}
      </p>
    );
  return (
    <MemoryEditor
      key={query.data.revision}
      environmentId={environmentId}
      projectId={projectId}
      memory={query.data}
      onSaved={onSaved}
      onClose={onClose}
    />
  );
}

function MemoryEditor({
  available = true,
  environmentId,
  projectId,
  memory,
  onBusyChange,
  onSaved,
  onClose,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  available?: boolean;
  memory: ForkMemory | null;
  onBusyChange?: (busy: boolean) => void;
  onSaved: (saved: ForkMemory | null) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const kindId = useId();
  const [id] = useState(() => memory?.id ?? randomUUID());
  const [title, setTitle] = useState(memory?.title ?? "");
  const [body, setBody] = useState(memory?.body ?? "");
  const [reason, setReason] = useState("");
  const [chosenKind, setKind] = useState<ForkMemory["kind"] | undefined>(memory?.kind);
  const kind = chosenKind ?? (projectId === null ? "preference" : "decision");
  const destination = `${environmentId}/${projectId}`;
  const [{ request, target }, setAttempt] = useState<{
    readonly request: RequestState;
    readonly target: string;
  }>({ request: IDLE_REQUEST, target: destination });
  const setRequest = (next: RequestState) => {
    setAttempt({ request: next, target: destination });
    onBusyChange?.(next.status === "running");
  };
  const busy = request.status === "running";
  const form = useRef<HTMLFormElement>(null);
  const [confirmForget, setConfirmForget] = useState(false);
  const canSave = useAtomValue(forkMemory.save.permissionAtom(environmentId));
  const canForget = useAtomValue(forkMemory.forget.permissionAtom(environmentId));
  const save = useAtomCommand(forkMemory.save, { label: "save memory" });
  const forget = useAtomCommand(forkMemory.forget, { label: "forget memory" });
  const changed = useAtomSet(forkMemory.changes(environmentId));
  const history = useEnvironmentQuery(
    memory ? forkMemory.history({ environmentId, input: { projectId, id } }) : null,
  );
  const submit = async () => {
    if (busy || !canSave || !available) return;
    setRequest({ status: "running" });
    const result = await save({
      environmentId,
      input: {
        projectId,
        id,
        commandId: CommandId.make(randomUUID()),
        expectedRevision: memory?.revision ?? 0,
        ...(memory?.archived && { archived: false }),
        kind,
        title,
        body,
        reason: reason.trim() || "Saved by the user.",
        sources: memory?.sources ?? [],
        // Saving a flagged note confirms it without the code that no longer backs it.
        ...(memory?.citations &&
          !memory.flagged && {
            citations: memory.citations.map(({ text: _text, ...ref }) => ref),
          }),
      },
    });
    if (result._tag === "Success") {
      setRequest(IDLE_REQUEST);
      changed((count) => count + 1);
      if (form.current) onSaved(result.value);
    } else setRequest({ status: "failed", error: String(squashAtomCommandFailure(result)) });
  };
  const remove = async () => {
    if (busy || !memory || !canForget) return;
    setRequest({ status: "running" });
    const result = await forget({
      environmentId,
      input: { projectId, id, expectedRevision: memory.revision },
    });
    if (result._tag === "Success") {
      setRequest(IDLE_REQUEST);
      changed((count) => count + 1);
      if (form.current) onSaved(null);
    } else setRequest({ status: "failed", error: String(squashAtomCommandFailure(result)) });
  };
  return (
    <div className="space-y-4 rounded-xl border p-4">
      <form
        ref={form}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <h3 className="font-medium">{memory ? gt`Edit memory` : gt`New note`}</h3>
        {memory?.flagged ? (
          <p role="status" className="text-sm">
            {gt`The code this note cites has changed. Agents don't see it until you update or archive it.`}
          </p>
        ) : null}
        {memory?.origin ? (
          <AutomaticChangeNotice
            environmentId={environmentId}
            memory={memory}
            origin={memory.origin}
          />
        ) : null}
        <label className="block space-y-2 text-sm">
          <span>{gt`Title`}</span>
          <Input
            autoFocus={memory === null}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            required
            readOnly={busy}
            maxLength={160}
          />
        </label>
        <div className="space-y-2 text-sm">
          <label htmlFor={kindId}>{gt`Kind`}</label>
          <Select
            value={kind}
            disabled={busy}
            onValueChange={(value) => {
              if (value) setKind(value);
            }}
          >
            <SelectTrigger id={kindId}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {(["preference", "decision", "lesson", "fact"] as const).map((value) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <label className="block space-y-2 text-sm">
          <span>{gt`What to remember`}</span>
          <Textarea
            value={body}
            onChange={(event) => setBody(event.target.value)}
            required
            readOnly={busy}
            maxLength={8000}
            rows={7}
          />
        </label>
        <label className="block space-y-2 text-sm">
          <span>{gt`Reason for this change`}</span>
          <Input
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            readOnly={busy}
            maxLength={1000}
            placeholder={gt`What changed or why this matters`}
          />
        </label>
        {request.status === "failed" && target === destination ? (
          <p role="alert" className="text-sm">
            {request.error}
          </p>
        ) : null}
        <div className="flex gap-2">
          <Button type="submit" disabled={busy || !canSave || !available}>
            {memory?.archived ? gt`Restore memory` : gt`Save memory`}
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
      </form>
      {memory ? (
        <>
          <details>
            <summary className="cursor-pointer text-sm font-medium">
              Sources ({memory.sources.length + (memory.citations?.length ?? 0)})
            </summary>
            <div className="mt-2 space-y-3">
              {memory.sources.map((source) => (
                <blockquote
                  key={`${source.threadId}/${source.messageId}`}
                  className="border-l-2 pl-3 text-sm"
                >
                  <p className="whitespace-pre-wrap">{source.text}</p>
                  <p className="mt-1 break-all text-xs text-muted-foreground">
                    {source.threadId} / {source.messageId}
                  </p>
                </blockquote>
              ))}
              {memory.citations?.map((citation) => (
                <blockquote
                  key={`${citation.path}:${citation.startLine}`}
                  className="border-l-2 pl-3 text-sm"
                >
                  <pre className="whitespace-pre-wrap wrap-anywhere text-xs">{citation.text}</pre>
                  <p className="mt-1 break-all text-xs text-muted-foreground">
                    {citation.path}:{citation.startLine}-{citation.endLine}
                    {citation.commit ? `@${citation.commit}` : ""}
                  </p>
                </blockquote>
              ))}
              {memory.sources.length === 0 && !memory.citations?.length ? (
                <p className="text-sm text-muted-foreground">Saved directly by the user.</p>
              ) : null}
            </div>
          </details>
          <details>
            <summary className="cursor-pointer text-sm font-medium">Revision history</summary>
            {history.error ? <p role="alert">{history.error}</p> : null}
            {history.data?.map((revision) => (
              <div key={revision.revision} className="mt-3 space-y-1 border-t pt-3 text-sm">
                <p>
                  {revision.archived && <>{gt`Archived`} · </>}Revision {revision.revision} ·{" "}
                  {new Date(revision.updatedAt).toLocaleString()}
                </p>
                <p>{revision.reason}</p>
                <p className="whitespace-pre-wrap text-muted-foreground">{revision.body}</p>
              </div>
            ))}
          </details>
          {confirmForget ? (
            <div className="space-y-2 border-t pt-4">
              <p className="text-sm">
                Forget this memory and its source copies and history? This cannot be undone.
              </p>
              <div className="flex gap-2">
                <Button
                  variant="destructive"
                  disabled={busy || !canForget}
                  onClick={() => void remove()}
                >
                  Forget permanently
                </Button>
                <Button variant="ghost" onClick={() => setConfirmForget(false)}>
                  Keep memory
                </Button>
              </div>
            </div>
          ) : (
            <Button variant="ghost" disabled={!canForget} onClick={() => setConfirmForget(true)}>
              Forget memory…
            </Button>
          )}
        </>
      ) : null}
    </div>
  );
}
