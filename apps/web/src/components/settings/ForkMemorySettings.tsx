import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { Switch } from "../ui/switch";
import { EnvironmentModel } from "./ForkCoordinatorAccounts";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function ForkMemorySettings({
  environmentId,
  supportsReviewerSelection,
}: {
  environmentId: EnvironmentId;
  supportsReviewerSelection: boolean;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const update = useUpdateEnvironmentSettings(environmentId);
  const setting = useSearchableSetting();
  const canEdit = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const capture = settings.textGenerationModelSelection.model;
  const rows = [
    {
      key: "forkAutomaticMemoryCapture",
      ...setting("automatic-memory-capture"),
      description: gt`After a run, the text generation model (${{ capture }} by default) can save up to three new notes. Undo them in Activity.`,
    },
    {
      key: "forkAutomaticDreams",
      ...setting("automatic-dreams"),
      description: gt`Dream reviews Main and each project up to once a day after three runs and 30 quiet minutes. It can archive one exact duplicate with Undo. You approve other changes.`,
    },
  ] as const;
  return (
    <section className="divide-y divide-border/60 rounded-xl border">
      {rows.map(({ key, ...row }) => (
        <SettingsRow
          key={key}
          {...row}
          control={
            <Switch
              aria-label={row.title}
              disabled={!canEdit}
              checked={settings[key]}
              onCheckedChange={(value) => update({ [key]: value })}
            />
          }
        />
      ))}
      {supportsReviewerSelection && (
        <div id="dream-model" className="divide-y divide-border/60">
          <EnvironmentModel environmentId={environmentId} field="forkDreamModel" />
          <EnvironmentModel environmentId={environmentId} field="forkDreamFallback" />
        </div>
      )}
    </section>
  );
}
