import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { getClientSettings, updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { forkMemory } from "~/state/forkMemory";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button, InlineButton } from "../ui/button";
import { Switch } from "../ui/switch";
import { SecretInput } from "./SecretInput";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";

export function JevProjectSettings() {
  const { connectedEnvironments } = useSettingsScope();
  const setting = useSearchableSetting()("jev-project-suggestions");
  // Even in All environments, a key belongs to exactly one server.
  return connectedEnvironments
    .filter((env) => env.serverConfig?.environment.capabilities.forkJev)
    .map(({ environmentId, label, serverConfig }, index) => (
      <JevRow
        key={environmentId}
        id={index === 0 ? setting.id : `${setting.id}-${environmentId}`}
        title={connectedEnvironments.length > 1 ? `${setting.title} · ${label}` : setting.title}
        environmentId={environmentId}
        label={label}
        configured={Boolean(serverConfig?.settings.forkJev.apiKey)}
      />
    ));
}

function JevRow({
  id,
  title,
  environmentId,
  label,
  configured,
}: {
  id: string;
  title: string;
  environmentId: EnvironmentId;
  label: string;
  configured: boolean;
}) {
  const gt = useGT();
  const allowed = useAtomValue(forkMemory.suggestProjects.permissionAtom(environmentId));
  const optedIn = useClientSettings((s) => s.forkJevEnvironments.includes(environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  function enable(on: boolean) {
    const others = getClientSettings().forkJevEnvironments.filter((id) => id !== environmentId);
    void updateClientSettings({ forkJevEnvironments: on ? [...others, environmentId] : others });
  }

  async function save(apiKey: string) {
    setSaving(true);
    const result = await update({ environmentId, input: { patch: { forkJev: { apiKey } } } });
    setSaving(false);
    if (result._tag !== "Success") return;
    if (!apiKey || !configured) enable(Boolean(apiKey));
    setDraft(null);
  }

  return (
    <SettingsRow
      id={id}
      title={title}
      devicePreference
      description={gt`After you pause in Main on this device, forkT sends unsent text and project names to TypeSafe. Jev suggests names you can add. API charges may apply.`}
      control={
        <>
          {configured && allowed && draft === null ? (
            <Button size="xs" variant="outline" onClick={() => setDraft("")}>
              <T>API key</T>
            </Button>
          ) : null}
          <Switch
            aria-label={title}
            checked={configured && optedIn}
            disabled={saving || (!allowed && !optedIn)}
            onCheckedChange={(checked) => {
              if (checked && !configured) setDraft("");
              else {
                setDraft(null);
                enable(checked);
              }
            }}
          />
        </>
      }
    >
      {draft !== null && allowed ? (
        <form
          className="my-2 grid gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (draft.trim() && !saving) void save(draft.trim());
          }}
        >
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            {gt`The API key is stored on ${{ environment: label }} and shared by its devices.`}
            <InlineButton
              render={
                <a href="https://console.typesafe.ai/keys" target="_blank" rel="noreferrer" />
              }
            >
              <T>Get an API key</T>
            </InlineButton>
          </div>
          <fieldset disabled={saving} className="flex min-w-0 flex-wrap items-center gap-2">
            <div className="min-w-40 flex-1">
              <SecretInput
                size="sm"
                aria-label={gt`TypeSafe API key`}
                placeholder={gt`TypeSafe API key`}
                configured={configured}
                value={draft}
                maxLength={1024}
                onChange={(event) => setDraft(event.target.value)}
              />
            </div>
            {configured ? (
              <Button
                type="button"
                size="xs"
                variant="ghost-destructive"
                onClick={() => void save("")}
              >
                <T>Remove key</T>
              </Button>
            ) : null}
            <Button type="button" size="xs" variant="outline" onClick={() => setDraft(null)}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" size="xs" disabled={!draft.trim()}>
              {configured ? gt`Save` : gt`Save and enable`}
            </Button>
          </fieldset>
        </form>
      ) : null}
    </SettingsRow>
  );
}
