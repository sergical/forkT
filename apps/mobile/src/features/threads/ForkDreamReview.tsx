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
import type {
  ForkDreamEdit,
  ForkDreamReview as ForkDreamReviewData,
  ForkDreamSuggestion,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { forkMemory } from "../../state/forkMemory";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { requestThreadMessageJump } from "./threadMessageJump";

export function ForkDreamResults({ thread }: { thread: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const canRead = useAtomValue(forkMemory.dreamResults.permissionAtom(thread.environmentId));
  const { data } = useEnvironmentQuery(
    canRead
      ? forkMemory.dreamResults.query({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId },
        })
      : null,
  );
  if (!canRead || !data?.length) return null;
  return (
    <View className="gap-1">
      {data.map((result) => (
        <Button
          key={result.threadId}
          tone="text"
          label={dreamResultLabel(result, m)}
          accessibilityLabel={gt`Open Dream review`}
          accessibilityHint={dreamResultLabel(result, m)}
          onPress={() =>
            navigation.dispatch(
              StackActions.push("Thread", {
                environmentId: thread.environmentId,
                threadId: result.threadId,
              }),
            )
          }
        />
      ))}
    </View>
  );
}

export function ForkDreamReview({ thread }: { thread: ScopedThreadRef }) {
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
  if (!canRead) return null;
  const review = query.data;
  const note = review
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
  const pending = changes.some((change) => !change.undone);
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
  return (
    <View className="gap-2 rounded-2xl border border-border bg-card-alt p-4">
      <AppText className="font-t3-bold">{dreamChangesLabel(changes.length, m)}</AppText>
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
      {error && <AppText accessibilityRole="alert">{error}</AppText>}
      {pending ? (
        <View className="flex-row">
          <Button label={gt`Undo`} disabled={!canUndo || busy} onPress={() => void run()} />
        </View>
      ) : (
        <AppText accessibilityLiveRegion="polite" className="font-t3-medium">
          {gt`Undone`}
        </AppText>
      )}
    </View>
  );
}

function DreamEdit({ thread, edit }: { thread: ScopedThreadRef; edit: ForkDreamEdit }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const decide = useAtomCommand(forkMemory.decideDream);
  const canDecide = useAtomValue(forkMemory.decideDream.permissionAtom(thread.environmentId));
  const { busy, error } = useAtomValue(forkMemory.dreamDecisionState(thread, edit.editId));
  const branchThreadId = edit.branchThreadId;
  const choose = (decision: "branch" | "keep") =>
    decide({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, suggestionId: edit.editId, decision },
    });
  return (
    <View className="gap-3 rounded-2xl border border-border bg-card-alt p-4">
      <AppText className="text-xs text-foreground-muted">
        {edit.find === ""
          ? gt`Proposed addition to ${{ path: edit.path }}`
          : gt`Proposed edit to ${{ path: edit.path }}`}
      </AppText>
      {edit.find !== "" && (
        <AppText selectable className="font-mono text-xs text-foreground-muted line-through">
          {edit.find}
        </AppText>
      )}
      <AppText selectable className="font-mono text-xs">
        {edit.replace}
      </AppText>
      <AppText selectable className="text-foreground-muted">
        {edit.reason}
      </AppText>
      {edit.status !== "pending" && (
        <AppText accessibilityLiveRegion="polite" className="font-t3-medium">
          {m(dreamEditStatuses[edit.status])}
        </AppText>
      )}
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
      {error && <AppText accessibilityRole="alert">{error}</AppText>}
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
  suggestion,
}: {
  thread: ScopedThreadRef;
  suggestion: ForkDreamSuggestion;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const decide = useAtomCommand(forkMemory.decideDream);
  const canDecide = useAtomValue(forkMemory.decideDream.permissionAtom(thread.environmentId));
  const { busy, confirmed, error } = useAtomValue(
    forkMemory.dreamDecisionState(thread, suggestion.suggestionId),
  );
  const status =
    suggestion.status === "saved" || suggestion.status === "kept"
      ? suggestion.status
      : (confirmed ?? suggestion.status);
  const choose = (decision: "save" | "keep") =>
    decide({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, suggestionId: suggestion.suggestionId, decision },
    });
  return (
    <View className="gap-3 rounded-2xl border border-border bg-card-alt p-4">
      {suggestion.original && (
        <MemoryWording
          label={
            suggestion.action === "retire"
              ? gt`Proposed for archive`
              : gt`Original · revision ${{ revision: suggestion.expectedRevision }}`
          }
          wording={suggestion.original}
        />
      )}
      {suggestion.action !== "retire" && (
        <MemoryWording
          label={
            suggestion.action === "new"
              ? gt`Proposed new memory`
              : gt`Proposed revision ${{ revision: suggestion.expectedRevision + 1 }}`
          }
          wording={suggestion.proposed}
        />
      )}
      <AppText selectable className="text-foreground-muted">
        {suggestion.reason}
      </AppText>
      {suggestion.sources.map((source) => (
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
      {status !== "pending" && (
        <AppText accessibilityLiveRegion="polite" className="font-t3-medium">
          {suggestion.action === "retire" && status === "saved"
            ? gt`Archived`
            : m(dreamDecisions[status])}
        </AppText>
      )}
      {error && <AppText accessibilityRole="alert">{error}</AppText>}
      {(status === "pending" || status === "stale") && (
        <View className="flex-row flex-wrap gap-2">
          {status === "pending" && (
            <Button
              tone="primary"
              label={
                suggestion.action === "retire"
                  ? gt`Archive`
                  : gt({ context: "verb, confirm button" })`Save`
              }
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
    </View>
  );
}
