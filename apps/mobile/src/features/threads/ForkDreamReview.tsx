import {
  type ForkDreamEdit,
  type ForkDreamReview as ForkDreamReviewData,
  type ForkDreamSuggestion,
} from "@t3tools/contracts/forkDream";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  dreamChangeActions,
  dreamChangesLabel,
  dreamDecisions,
  dreamEditStatuses,
  dreamMemoryKinds,
  dreamResultLabel,
  dreamReviewNote,
} from "@t3tools/client-runtime/state/fork-memory";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useEffect, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { useEnvironmentServerConfig, useProject, useProjects } from "../../state/entities";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { forkMemory } from "../../state/forkMemory";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";

function DreamDetails({ label, children }: { label: string; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        className="min-h-[44px] justify-center self-start active:opacity-70 android:min-h-[48px]"
      >
        <AppText className="font-t3-medium text-primary-text">{label}</AppText>
      </Pressable>
      {expanded && <View className="gap-3 pb-2">{children}</View>}
    </View>
  );
}

function useDreamRefresh(running: boolean, refresh: () => void) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The server validates replies after the last run event.
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [running, refresh]);
}

export function ForkDreamResults({ thread }: { thread: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const navigation = useNavigation();
  const canRead = useAtomValue(forkMemory.dreamResults.permissionAtom(thread.environmentId));
  const projects = useProjects();
  const { data, refresh } = useEnvironmentQuery(
    canRead
      ? forkMemory.dreamResults.query({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId },
        })
      : null,
  );
  useDreamRefresh(data?.some((item) => item.state === "running") ?? false, refresh);
  if (!canRead || !data?.length) return null;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const results = data.map((result) => (
    <Button
      key={result.threadId}
      tone="text"
      label={[
        result.main
          ? gt`Main`
          : projects.find(
              (p) => p.environmentId === thread.environmentId && p.id === result.projectId,
            )?.title,
        result.instanceId,
        dreamResultLabel(result, m),
        date.format(new Date(result.completedAt)),
      ]
        .filter(Boolean)
        .join(" · ")}
      onPress={() =>
        navigation.dispatch(
          StackActions.push("Thread", {
            environmentId: thread.environmentId,
            threadId: result.threadId,
          }),
        )
      }
    />
  ));
  return <DreamDetails label={gt`Dream history`}>{results}</DreamDetails>;
}

export function ForkDreamReview({
  thread,
  waiting,
}: {
  thread: ScopedThreadRef;
  waiting: boolean;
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
  const project = useProject(
    review && !review.main ? scopeProjectRef(thread.environmentId, review.projectId) : null,
  );
  if (!canRead) return null;
  const scope = review?.main ? gt`Main` : project?.title;
  const note = waiting
    ? gt`Dream is waiting for a response.`
    : review
      ? dreamReviewNote(review, m)
      : (query.error ??
        (query.isSuccess
          ? gt`Review details are unavailable. See the conversation.`
          : gt`Loading review…`));
  return (
    <View className="my-3 gap-3">
      <AppText accessibilityRole="header" className="font-t3-bold text-lg">
        {gt`Dream review`}
      </AppText>
      {scope && <AppText className="text-foreground-muted">{scope}</AppText>}
      {note && <AppText>{note}</AppText>}
      {query.error && <Button tone="text" label={gt`Retry`} onPress={query.refresh} />}
      {review?.state === "ready" && review.changes.length > 0 && (
        <DreamChanges thread={thread} changes={review.changes} />
      )}
      {review?.state === "ready" &&
        review.suggestions.map((suggestion) => (
          <DreamSuggestion key={suggestion.suggestionId} thread={thread} suggestion={suggestion} />
        ))}
      {review?.state === "ready" &&
        review.edits.map((edit) => <DreamEdit key={edit.editId} thread={thread} edit={edit} />)}
    </View>
  );
}

function DreamChanges({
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
    <View className="gap-1">
      {changes.map((change) => (
        <AppText key={change.changeId} selectable>
          <AppText className="text-foreground-muted">
            {m(dreamChangeActions[change.action])}
          </AppText>{" "}
          {change.title}
          {change.undone ? (
            <AppText className="text-foreground-muted"> · {gt`Undone`}</AppText>
          ) : null}
        </AppText>
      ))}
    </View>
  );
  return (
    <View className="gap-2 rounded-2xl border border-border bg-card-alt p-4">
      <AppText className="font-t3-bold">
        {pending.length > 0 ? dreamChangesLabel(pending.length, m) : gt`Undone`}
      </AppText>
      {error && <AppText accessibilityRole="alert">{error}</AppText>}
      {pending.length > 0 && (
        <View className="flex-row">
          <Button
            label={gt`Undo saved changes`}
            disabled={!canUndo || busy}
            onPress={() => void run()}
          />
        </View>
      )}
      {changes.length > 1 ? (
        <DreamDetails label={gt`Changed notes`}>{changedNotes}</DreamDetails>
      ) : (
        changedNotes
      )}
    </View>
  );
}

function DreamEdit({ thread, edit: fetched }: { thread: ScopedThreadRef; edit: ForkDreamEdit }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const decide = useAtomCommand(forkMemory.decideDream);
  const canDecide = useAtomValue(forkMemory.decideDream.permissionAtom(thread.environmentId));
  const request = useAtomValue(forkMemory.dreamDecisionState(thread, fetched.editId));
  const edit =
    (request.status === "decided"
      ? request.review.edits.find((item) => item.editId === fetched.editId)
      : undefined) ?? fetched;
  const busy = request.status === "deciding" || request.status === "decided";
  const branchThreadId = edit.branchThreadId;
  const choose = (decision: "branch" | "keep") =>
    decide({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, suggestionId: edit.editId, decision },
    });
  return (
    <View className="gap-3 rounded-2xl border border-border bg-card-alt p-4">
      <AppText className="text-xs text-foreground-muted">
        {edit.find === "" ? gt`Add to ${{ path: edit.path }}` : gt`Edit ${{ path: edit.path }}`}
      </AppText>
      <AppText accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
        {m(dreamEditStatuses[edit.status])}
      </AppText>
      {branchThreadId && (
        <Button
          tone="text"
          label={gt`Open branch thread`}
          onPress={() =>
            navigation.dispatch(
              StackActions.push("Thread", {
                environmentId: thread.environmentId,
                threadId: branchThreadId,
              }),
            )
          }
        />
      )}
      <AppText numberOfLines={2}>{edit.replace}</AppText>
      {request.status === "failed" && <AppText accessibilityRole="alert">{request.error}</AppText>}
      {edit.status === "pending" && (
        <View className="flex-row flex-wrap gap-2">
          <Button
            tone="primary"
            label={gt`Open as branch`}
            disabled={!canDecide || busy}
            onPress={() => void choose("branch")}
          />
          <Button
            label={gt`Keep as is`}
            disabled={!canDecide || busy}
            onPress={() => void choose("keep")}
          />
        </View>
      )}
      <DreamDetails label={gt`Edit, reason and sources`}>
        {edit.find !== "" && (
          <AppText selectable className="font-mono text-xs text-foreground-muted line-through">
            {edit.find}
          </AppText>
        )}
        <AppText selectable className="font-mono text-xs">
          {edit.replace}
        </AppText>
        <AppText className="font-medium">{gt`Reason`}</AppText>
        <AppText selectable className="text-foreground-muted">
          {edit.reason}
        </AppText>
        <DreamSources thread={thread} sources={edit.sources} />
      </DreamDetails>
    </View>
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
    <View className="gap-1">
      <AppText className="text-xs text-foreground-muted">
        {label} · {m(dreamMemoryKinds[wording.kind])}
      </AppText>
      <AppText selectable className="font-t3-bold">
        {wording.title}
      </AppText>
      <AppText selectable>{wording.body}</AppText>
    </View>
  );
}

function DreamSuggestion({
  thread,
  suggestion: fetched,
}: {
  thread: ScopedThreadRef;
  suggestion: ForkDreamSuggestion;
}) {
  const gt = useGT();
  const m = useMessages();
  const decide = useAtomCommand(forkMemory.decideDream);
  const canDecide = useAtomValue(forkMemory.decideDream.permissionAtom(thread.environmentId));
  const request = useAtomValue(forkMemory.dreamDecisionState(thread, fetched.suggestionId));
  const suggestion =
    (request.status === "decided"
      ? request.review.suggestions.find((item) => item.memoryId === fetched.memoryId)
      : undefined) ?? fetched;
  const busy = request.status === "deciding" || request.status === "decided";
  const { status } = suggestion;
  const canUndo = useEnvironmentServerConfig(thread.environmentId)?.environment.capabilities
    .forkDreamInbox;
  const choose = (decision: "save" | "keep" | "undo") =>
    decide({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, suggestionId: suggestion.suggestionId, decision },
    });
  const statusLabel =
    suggestion.action === "retire" && status === "saved" ? gt`Archived` : m(dreamDecisions[status]);
  return (
    <View className="gap-3 rounded-2xl border border-border bg-card-alt p-4">
      <AppText accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
        {statusLabel}
      </AppText>
      {suggestion.original && (
        <MemoryWording label={gt`Current wording`} wording={suggestion.original} />
      )}
      {suggestion.action !== "retire" && (
        <MemoryWording label={gt`Suggested wording`} wording={suggestion.proposed} />
      )}
      {canUndo && (status === "saved" || status === "kept") && (
        <Button
          label={gt`Undo`}
          disabled={!canDecide || busy}
          onPress={() => void choose("undo")}
        />
      )}
      {status === "stale" && <AppText>{gt`This note changed since Dream reviewed it.`}</AppText>}
      {request.status === "failed" && <AppText accessibilityRole="alert">{request.error}</AppText>}
      {(status === "pending" || status === "stale") && (
        <View className="flex-row flex-wrap gap-2">
          {status === "pending" && (
            <Button
              tone="primary"
              label={suggestion.action === "retire" ? gt`Archive` : gt`Save note`}
              disabled={!canDecide || busy}
              onPress={() => void choose("save")}
            />
          )}
          <Button
            label={gt`Keep as is`}
            disabled={!canDecide || busy}
            onPress={() => void choose("keep")}
          />
        </View>
      )}
      <DreamDetails label={gt`Wording, reason and sources`}>
        <AppText className="font-medium">{gt`Reason`}</AppText>
        <AppText selectable className="text-foreground-muted">
          {suggestion.reason}
        </AppText>
        <AppText className="font-medium">{gt`Source messages`}</AppText>
        <DreamSources thread={thread} sources={suggestion.sources} />
      </DreamDetails>
    </View>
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
  const navigation = useNavigation();
  return (
    <>
      {sources.map((source) => (
        <View
          key={source.threadId + "/" + source.messageId}
          className="border-l-2 border-border pl-3"
        >
          <AppText selectable>{source.text}</AppText>
          <Button
            tone="text"
            label={gt`Open source message`}
            onPress={() => {
              requestThreadMessageJump(
                scopedThreadKey(thread.environmentId, source.threadId),
                source.messageId,
              );
              navigation.dispatch(
                StackActions.push("Thread", {
                  environmentId: thread.environmentId,
                  threadId: source.threadId,
                }),
              );
            }}
          />
        </View>
      ))}
    </>
  );
}
