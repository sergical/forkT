import { dreamReplyAccounts } from "@t3tools/client-runtime/state/fork-memory";
import type { ModelSelection, ServerSettingsPatch } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { useEnvironmentServerConfig } from "../../state/entities";
import { buildModelOptions } from "../../lib/modelOptions";
import { CatalogPicker } from "./CatalogPicker";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsSection } from "./components/SettingsSection";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";

const modelId = (choice: ModelSelection | null) =>
  choice ? JSON.stringify([choice.instanceId, choice.model]) : "";

export function DreamSettings({
  target,
  disabledFor,
  write,
}: {
  target: ScopedMobileSettingsTarget;
  disabledFor: (key: string) => boolean;
  write: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const [field, setField] = useState<"forkDreamModel" | "forkDreamFallback" | null>(null);
  const { environment, settings } = target;
  const config = useEnvironmentServerConfig(environment.environmentId);
  const models = buildModelOptions(config, null, undefined, null).filter(
    (m) => !m.isUnavailable && !m.isRetired && !m.isHidden,
  );
  const options = models.map((option) => ({
    id: modelId(option.selection),
    name: option.label,
    account: option.providerLabel,
    selection: option.selection,
  }));
  const enabled = settings.forkDreamReplyProviders;
  const accounts = dreamReplyAccounts(config?.providers ?? [], enabled);
  const fields = {
    forkDreamModel: { title: gt`Dream reviewer`, empty: gt`Follow coordinator` },
    forkDreamFallback: { title: gt`Fallback reviewer`, empty: gt`Off` },
  };
  return (
    <>
      <SettingsSection
        title={gt`Dream review`}
        footer={gt`If the reviewer has no allowance left, send the same excerpts to this account instead. Usage charges may apply.`}
      >
        {(["forkDreamModel", "forkDreamFallback"] as const).map((key) => {
          const current = settings[key];
          const selected = options.find((o) => o.id === modelId(current));
          return (
            <SettingsRow
              key={key}
              icon="moon"
              label={fields[key].title}
              disabled={disabledFor(key)}
              valuePosition="below"
              value={
                selected
                  ? `${selected.account} · ${selected.name}`
                  : current
                    ? `${current.instanceId} · ${current.model}`
                    : fields[key].empty
              }
              onPress={() => setField(field === key ? null : key)}
            />
          );
        })}
      </SettingsSection>
      {field && (
        <CatalogPicker
          key={field}
          title={fields[field].title}
          items={[{ id: "", name: fields[field].empty, selection: null, account: "" }, ...options]}
          value={modelId(settings[field])}
          disabled={disabledFor(field)}
          onChange={(option) => {
            write({ [field]: option.selection });
            setField(null);
          }}
          describe={(option) => option.account}
          searchLabel={gt`Search models`}
          placeholder={gt`Search models`}
          empty={gt`No models found`}
          showAllLabel={() => gt`Show more`}
        />
      )}
      {accounts.length > 0 && (
        <SettingsSection
          title={gt`Save reviews from provider replies`}
          footer={gt`Choose which accounts can return a review without calling tools. A scheduled review can archive one exact duplicate with Undo. You approve other changes.`}
        >
          {accounts.map(({ instanceId: id, displayName: name }) => (
            <SettingsSwitchRow
              key={id}
              icon="moon"
              label={name}
              subtitle={id}
              value={enabled.includes(id)}
              disabled={disabledFor("forkDreamReplyProviders")}
              onValueChange={(checked) =>
                write({
                  forkDreamReplyProviders: checked
                    ? [...enabled, id]
                    : enabled.filter((entry) => entry !== id),
                })
              }
            />
          ))}
        </SettingsSection>
      )}
    </>
  );
}
