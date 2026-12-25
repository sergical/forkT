import { type ForkMemoryChange } from "@t3tools/contracts/forkMemory";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { dreamChangeActions } from "@t3tools/client-runtime/state/fork-memory";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { forkMemory } from "../../../state/forkMemory";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";

/** Recent automatic memory changes on each environment, each with its own Undo. */
export function MemoryChangesRows({
  environments,
}: {
  readonly environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>;
}) {
  return environments.map(({ environmentId }) => (
    <EnvironmentChanges key={environmentId} environmentId={environmentId} />
  ));
}

function EnvironmentChanges({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const { data } = useEnvironmentQuery(forkMemory.automaticChanges({ environmentId, input: {} }));
  const recent = (data ?? []).slice(0, 8);
  if (recent.length === 0) return null;
  return (
    <View className="gap-2 px-4 py-3">
      <AppText className="text-xs text-foreground-muted">{gt`Recent automatic changes`}</AppText>
      {recent.map((change) => (
        <ChangeRow key={change.changeId} environmentId={environmentId} change={change} />
      ))}
    </View>
  );
}

function ChangeRow({
  environmentId,
  change,
}: {
  readonly environmentId: EnvironmentId;
  readonly change: ForkMemoryChange;
}) {
  const gt = useGT();
  const m = useMessages();
  const undo = useAtomCommand(forkMemory.undo, { label: "undo memory change" });
  const canUndo = useAtomValue(forkMemory.undo.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    const result = await undo({
      environmentId,
      input: { batchId: change.batchId, changeId: change.changeId },
    });
    setBusy(false);
    if (result._tag === "Failure") setError(String(squashAtomCommandFailure(result)));
    else if (result.value.skipped > 0)
      setError(gt`This note changed again since, so it was left as it is.`);
  };
  return (
    <View className="gap-1">
      <View className="flex-row items-center gap-2">
        <AppText className="flex-1" numberOfLines={1}>
          {change.title}
        </AppText>
        <AppText className="text-xs text-foreground-muted">
          {m(dreamChangeActions[change.action])}
        </AppText>
        {change.undone ? (
          <AppText className="text-xs text-foreground-muted">{gt`Undone`}</AppText>
        ) : (
          <Button
            tone="text"
            label={gt`Undo`}
            accessibilityHint={change.title}
            disabled={!canUndo || busy}
            onPress={() => void run()}
          />
        )}
      </View>
      {error && <AppText accessibilityRole="alert">{error}</AppText>}
    </View>
  );
}
