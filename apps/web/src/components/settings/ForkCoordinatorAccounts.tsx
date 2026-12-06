import { useAtomValue } from "@effect/atom-react";
import {
  forkPayPerTokenRoute,
  isForkRoutingDriverExcluded,
  isProviderAvailable,
  type EnvironmentId,
} from "@t3tools/contracts";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { pickModelSelection } from "@t3tools/shared/model";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { ForkRoutingPools } from "./ForkRoutingPools";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "./settingsLayout";

export function ForkCoordinatorAccounts({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const canEdit = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [editing, setEditing] = useState(false);
  const policy = settings?.forkCoordinatorRouting;
  const excludedDrivers = policy?.excludedDrivers ?? [];
  const accounts = (providers ?? []).filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.status !== "error" &&
      provider.status !== "disabled" &&
      provider.auth.status !== "unauthenticated",
  );
  const allowed = accounts.filter(
    (account) =>
      !isForkRoutingDriverExcluded(account.driver, excludedDrivers) &&
      !policy?.excludedInstances.includes(account.instanceId),
  );
  const routingTitle = gt`Coordinator routing`;
  return (
    <>
      <SettingsRow
        title={routingTitle}
        description={gt`Coordinators pick a model for each task from your model pools, using the accounts with the most allowance left.`}
        control={
          <Switch
            aria-label={routingTitle}
            disabled={!canEdit || !settings}
            checked={policy !== undefined}
            onCheckedChange={(enabled) =>
              updateSettings({ forkCoordinatorRoutingEnabled: enabled })
            }
          />
        }
      />
      <CoordinatorModel environmentId={environmentId} />
      {policy === undefined ? null : (
        <>
          <SettingsRow
            title={gt`Coordinator accounts`}
            description={
              allowed.length === 0
                ? gt`No allowed accounts.`
                : new Intl.ListFormat().format(allowed.map(resolveProviderInstanceDisplayName))
            }
            control={
              <div className="flex items-center gap-2">
                <Link to="/settings/usage" hash="limits" className="text-sm underline">
                  <T>Usage limits</T>
                </Link>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!canEdit || accounts.length === 0}
                  aria-expanded={editing}
                  onClick={() => setEditing((open) => !open)}
                >
                  {editing ? <T>Close</T> : <T>Edit</T>}
                </Button>
              </div>
            }
          >
            {editing ? (
              <div className="space-y-2">
                {accounts.map((account) => {
                  const excludedByProvider = isForkRoutingDriverExcluded(
                    account.driver,
                    excludedDrivers,
                  );
                  const checked =
                    !excludedByProvider && !policy.excludedInstances.includes(account.instanceId);
                  const name = resolveProviderInstanceDisplayName(account);
                  const payPerToken = forkPayPerTokenRoute(account.auth) !== undefined;
                  return (
                    <label
                      key={account.instanceId}
                      className="flex items-center justify-between gap-3"
                    >
                      <span className="text-sm">
                        {name}
                        {payPerToken ? (
                          <span className="ms-2 text-xs text-muted-foreground">
                            <T>Pay-per-token</T>
                          </span>
                        ) : null}
                        {excludedByProvider ? (
                          <span className="ms-2 text-xs text-muted-foreground">
                            <T>Provider excluded in settings.json</T>
                          </span>
                        ) : null}
                      </span>
                      <Switch
                        checked={checked}
                        disabled={!canEdit || excludedByProvider}
                        onCheckedChange={(enabled) =>
                          updateSettings({
                            forkCoordinatorAccountAccess: {
                              instanceId: account.instanceId,
                              allowed: enabled,
                            },
                          })
                        }
                      />
                    </label>
                  );
                })}
              </div>
            ) : null}
          </SettingsRow>
          <ForkRoutingPools environmentId={environmentId} />
        </>
      )}
    </>
  );
}

function CoordinatorModel({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const canEdit = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const chosen = settings.forkCoordinatorModelSelection;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const shown =
    chosen ??
    settings.defaultModelSelection ??
    (entries[0]?.models[0]
      ? { instanceId: entries[0].instanceId, model: entries[0].models[0].slug }
      : null);
  const title = gt`Coordinator model`;
  return (
    <SettingsRow
      title={title}
      description={gt`Main and new project coordinators start on this model. Automatic picks from the Plan pool.`}
      resetAction={
        chosen === null ? null : (
          <SettingResetButton
            ariaLabel={gt`Reset coordinator model to automatic`}
            disabled={!canEdit}
            onClick={() => updateSettings({ forkCoordinatorModelSelection: null })}
          />
        )
      }
      control={
        shown === null ? (
          <span className="text-sm text-muted-foreground">
            <T>No providers available</T>
          </span>
        ) : (
          <ProviderModelPicker
            environmentId={environmentId}
            activeInstanceId={shown.instanceId}
            model={shown.model}
            lockedProvider={null}
            instanceEntries={entries}
            modelOptionsByInstance={getCustomModelOptionsByInstance(
              settings,
              providers,
              shown.instanceId,
              shown.model,
            )}
            disabled={!canEdit}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            triggerAriaLabel={title}
            {...(chosen === null
              ? { triggerLabel: gt({ context: "model picked for you" })`Automatic` }
              : {})}
            onInstanceModelChange={(instanceId, model) =>
              updateSettings({
                forkCoordinatorModelSelection: pickModelSelection(chosen, instanceId, model),
              })
            }
          />
        )
      }
    />
  );
}
