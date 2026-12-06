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
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { ForkRoutingPools } from "./ForkRoutingPools";
import { SettingsRow } from "./settingsLayout";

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
