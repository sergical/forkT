import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useLocation } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { dreamReplyAccounts } from "@t3tools/client-runtime/state/fork-memory";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { Switch } from "../ui/switch";
import { EnvironmentModel } from "./ForkCoordinatorAccounts";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function ForkMemorySettings({
  environmentId,
  supportsReplies,
}: {
  environmentId: EnvironmentId;
  supportsReplies: boolean;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const update = useUpdateEnvironmentSettings(environmentId);
  const setting = useSearchableSetting();
  const canEdit = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const enabled = settings.forkDreamReplyProviders ?? [];
  const accounts = dreamReplyAccounts(providers, enabled);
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
      description: gt`After three finished runs and 30 quiet minutes, Dream reviews Main and each project separately, at most once a day each.`,
    },
  ] as const;
  const toolSettings = useLocation({ select: (l) => l.hash === "codex-dream-submission" });
  const native = setting("codex-dream-submission");
  return (
    <div className="space-y-5">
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
        {supportsReplies && (
          <div id="dream-model" className="divide-y divide-border/60">
            <EnvironmentModel environmentId={environmentId} field="forkDreamModel" />
            <EnvironmentModel environmentId={environmentId} field="forkDreamFallback" />
          </div>
        )}
      </section>
      {supportsReplies && (
        <section>
          <h3 className="font-medium">{gt`Save reviews from provider replies`}</h3>
          <p className="mt-1 max-w-prose text-sm text-muted-foreground">{gt`Choose which accounts can return a review without calling tools. A scheduled review can archive one exact duplicate with Undo. You approve other changes.`}</p>
          <div className="mt-3 divide-y divide-border/60 rounded-xl border">
            {accounts.map((entry) => {
              const checked = enabled.includes(entry.instanceId);
              return (
                <SettingsRow
                  key={entry.instanceId}
                  title={entry.displayName}
                  description={entry.instanceId}
                  control={
                    <Switch
                      aria-label={entry.displayName}
                      checked={checked}
                      disabled={!canEdit}
                      onCheckedChange={(value) =>
                        update({
                          forkDreamReplyProviders: value
                            ? [...enabled, entry.instanceId]
                            : enabled.filter((id) => id !== entry.instanceId),
                        })
                      }
                    />
                  }
                />
              );
            })}
            {!accounts.length && (
              <p className="p-4 text-sm text-muted-foreground">{gt`Connect a provider to save reviews.`}</p>
            )}
          </div>
        </section>
      )}
      <details open={toolSettings || settings.forkCodexDreamSubmission || !supportsReplies}>
        <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">{gt`Tool permissions`}</summary>
        <section className="rounded-xl border">
          <SettingsRow
            {...native}
            description={gt`Allow the Codex tool to save reviews when reply saving is off. Your Codex restrictions still apply.`}
            control={
              <Switch
                aria-label={native.title}
                disabled={!canEdit}
                checked={settings.forkCodexDreamSubmission}
                onCheckedChange={(value) => update({ forkCodexDreamSubmission: value })}
              />
            }
          />
        </section>
      </details>
    </div>
  );
}
