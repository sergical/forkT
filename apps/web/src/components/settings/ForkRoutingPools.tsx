import { type ServerProvider } from "@t3tools/contracts/server";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import {
  DEFAULT_FORK_ROUTING_POOLS,
  FORK_ANY_PROVIDER,
  FORK_TASK_TYPES,
  forkRoutingDriverKind,
  forkRoutingPool,
  forkRoutingPoolIndex,
  type ForkRoutingPool,
  type ForkTaskType,
} from "@t3tools/contracts/forkCoordinator";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { SettingsRow } from "./settingsLayout";

const driverName = (driver: string) =>
  PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make(forkRoutingDriverKind(driver))] ?? driver;

/** One option per connected model, plus one "any model" option per provider. */
function poolOptions(providers: readonly ServerProvider[]) {
  const seen = new Set<string>();
  return providers.flatMap((provider) => {
    const driver = ProviderDriverKind.make(forkRoutingDriverKind(provider.driver));
    return [
      { driver, model: "*", label: null },
      ...provider.models.map((model) => ({
        driver,
        model: model.slug,
        label: model.name,
      })),
    ].filter((option) => {
      const key = `${option.driver}\u0000${option.model}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  });
}

export function ForkRoutingPools({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const canEdit = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [taskType, setTaskType] = useState<ForkTaskType>("build");
  const [adding, setAdding] = useState<string | null>(null);
  const policy = settings?.forkCoordinatorRouting;
  if (policy === undefined) return null;
  const pool = forkRoutingPool(policy.pools, taskType);
  const save = (next: Partial<ForkRoutingPool>) =>
    updateSettings({ forkCoordinatorRoutingPool: { ...pool, ...next } });
  const titles: Record<ForkTaskType, string> = {
    plan: gt({ context: "kind of work" })`Plan`,
    build: gt({ context: "kind of work" })`Build`,
    review: gt({ context: "kind of work" })`Review`,
    quick: gt({ context: "kind of work" })`Quick`,
    explore: gt({ context: "kind of work" })`Explore`,
  };
  const descriptions: Record<ForkTaskType, string> = {
    plan: gt`Design and architecture decisions.`,
    build: gt`Code changes and tests.`,
    review: gt`Reviews of changes and plans.`,
    quick: gt`Small, mechanical edits.`,
    explore: gt`Read-only research and investigation.`,
  };
  const usable = providers.filter((provider) => provider.enabled && provider.installed);
  const defaultEntries =
    DEFAULT_FORK_ROUTING_POOLS.find((candidate) => candidate.taskType === taskType)?.models ?? [];
  const options = [
    ...defaultEntries
      .filter((entry) => entry.driver === FORK_ANY_PROVIDER)
      .map((entry) => ({ ...entry, label: null })),
    ...poolOptions(usable),
  ].filter(
    (option) =>
      !pool.models.some(
        (entry) =>
          forkRoutingDriverKind(entry.driver) === option.driver && entry.model === option.model,
      ),
  );
  const entryProvider = (entry: ForkRoutingPool["models"][number]) =>
    entry.driver === FORK_ANY_PROVIDER ? gt`Any provider` : driverName(entry.driver);
  const entryLabel = (entry: ForkRoutingPool["models"][number]) => {
    const provider = entryProvider(entry);
    if (entry.model !== "*") return `${provider} · ${entry.model}`;
    return entry.driver === FORK_ANY_PROVIDER ? gt`Any model` : gt`Any ${{ provider }} model`;
  };
  const entryName = (entry: ForkRoutingPool["models"][number]) => {
    if (entry.model === "*" || !entry.model.includes("*")) return entryLabel(entry);
    return (
      <>
        {entryProvider(entry)} · <code className="font-mono text-xs">{entry.model}</code>
      </>
    );
  };
  const optionLabel = (option: (typeof options)[number]) => {
    if (option.driver === FORK_ANY_PROVIDER) return entryLabel(option);
    const provider = driverName(option.driver);
    return option.label === null ? gt`Any ${{ provider }} model` : `${provider} · ${option.label}`;
  };
  const matchCount = (index: number) =>
    usable.reduce(
      (count, provider) =>
        count +
        provider.models.filter(
          (model) =>
            forkRoutingPoolIndex({ models: [pool.models[index]!] }, provider.driver, model.slug) ===
            0,
        ).length,
      0,
    );
  const move = (index: number, steps: number) => {
    const models = [...pool.models];
    const [entry] = models.splice(index, 1);
    models.splice(index + steps, 0, entry!);
    save({ models });
  };
  const isDefault =
    JSON.stringify(pool) ===
    JSON.stringify(DEFAULT_FORK_ROUTING_POOLS.find((candidate) => candidate.taskType === taskType));
  const poolTitle = titles[taskType];
  return (
    <SettingsRow
      title={gt`Model pools`}
      description={gt`Choose which models coordinators may use for each kind of work. Each task goes to the first listed model with allowance left. A model you pick yourself always wins.`}
      control={
        <Select
          value={taskType}
          onValueChange={(value) => {
            if (value) setTaskType(value);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Kind of work`}>
            <SelectValue>{poolTitle}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {FORK_TASK_TYPES.map((type) => (
              <SelectItem key={type} value={type}>
                {titles[type]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    >
      <div className="space-y-4">
        <p className="text-xs text-muted-foreground">{descriptions[taskType]}</p>
        {pool.models.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <T>No models. Coordinators cannot route this kind of work.</T>
          </p>
        ) : (
          <ol className="divide-y rounded-lg border">
            {pool.models.map((entry, index) => {
              const name = entryLabel(entry);
              const matches = matchCount(index);
              return (
                <li
                  key={`${entry.driver}:${entry.model}`}
                  className="flex items-center gap-2 py-1.5 ps-3 pe-1.5"
                >
                  <span className="text-xs tabular-nums text-muted-foreground">{index + 1}</span>
                  <span className="min-w-0 flex-1 text-sm break-words">{entryName(entry)}</span>
                  {matches === 0 ? (
                    <span className="text-2xs text-muted-foreground">
                      <T>Not connected</T>
                    </span>
                  ) : null}
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={!canEdit || index === 0}
                    aria-label={gt`Move ${{ name }} up`}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUpIcon />
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={!canEdit || index === pool.models.length - 1}
                    aria-label={gt`Move ${{ name }} down`}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDownIcon />
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={!canEdit}
                    aria-label={gt`Remove ${{ name }}`}
                    onClick={() => save({ models: pool.models.filter((_, at) => at !== index) })}
                  >
                    <XIcon />
                  </Button>
                </li>
              );
            })}
          </ol>
        )}
        <div className="flex items-center gap-2">
          <Select
            value={adding}
            onValueChange={(value) => setAdding(value)}
            disabled={!canEdit || options.length === 0}
          >
            <SelectTrigger size="sm" className="min-w-0 flex-1" aria-label={gt`Model to add`}>
              <SelectValue>
                {(value: string | null) => {
                  const option = options.find((candidate) => key(candidate) === value);
                  return option ? optionLabel(option) : gt`Choose a model`;
                }}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {options.map((option) => (
                <SelectItem key={key(option)} value={key(option)}>
                  {optionLabel(option)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            disabled={!canEdit || !options.some((option) => key(option) === adding)}
            onClick={() => {
              const option = options.find((candidate) => key(candidate) === adding);
              if (!option) return;
              save({ models: [...pool.models, { driver: option.driver, model: option.model }] });
              setAdding(null);
            }}
          >
            <T>Add</T>
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm">
            <T>Skip accounts with less allowance left than</T>
          </p>
          <MinimumField
            key={`${taskType}:${pool.minRemainingPercent}`}
            value={pool.minRemainingPercent}
            disabled={!canEdit}
            labels={{
              input: gt`Minimum allowance left`,
              decrease: gt`Lower the minimum`,
              increase: gt`Raise the minimum`,
            }}
            onCommit={(minRemainingPercent) => save({ minRemainingPercent })}
          />
        </div>
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-sm">
              <T>Allow pay-per-token accounts</T>
            </p>
            <p className="text-xs text-muted-foreground">
              <T>
                API-key, Bedrock and custom-endpoint accounts bill per use. They are used only when
                no subscription has allowance.
              </T>
            </p>
          </div>
          <Switch
            aria-label={gt`Allow pay-per-token accounts`}
            checked={pool.allowPayPerToken}
            disabled={!canEdit}
            onCheckedChange={(allowPayPerToken) => save({ allowPayPerToken })}
          />
        </div>
        {isDefault ? null : (
          <Button
            variant="ghost"
            size="sm"
            disabled={!canEdit}
            onClick={() =>
              updateSettings({
                forkCoordinatorRoutingPool: forkRoutingPool(undefined, taskType),
              })
            }
          >
            <T>Restore default pool</T>
          </Button>
        )}
      </div>
    </SettingsRow>
  );
}

const key = (option: { driver: string; model: string }) => `${option.driver}:${option.model}`;

function MinimumField(props: {
  value: number;
  disabled: boolean;
  labels: { readonly input: string; readonly decrease: string; readonly increase: string };
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState<number | null>(props.value);
  return (
    <NumberField
      value={draft}
      min={0}
      max={100}
      step={5}
      size="sm"
      className="w-32"
      disabled={props.disabled}
      format={{ style: "unit", unit: "percent", maximumFractionDigits: 0 }}
      onValueChange={setDraft}
      onValueCommitted={(next) => {
        if (next === null) return setDraft(props.value);
        const value = Math.round(Math.min(100, Math.max(0, next)));
        setDraft(value);
        if (value !== props.value) props.onCommit(value);
      }}
    >
      <NumberFieldGroup>
        <NumberFieldDecrement aria-label={props.labels.decrease} />
        <NumberFieldInput aria-label={props.labels.input} onKeyDown={commitNumberFieldOnEnter} />
        <NumberFieldIncrement aria-label={props.labels.increase} />
      </NumberFieldGroup>
    </NumberField>
  );
}
