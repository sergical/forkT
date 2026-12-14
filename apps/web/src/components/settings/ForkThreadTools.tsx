import { useAtomValue } from "@effect/atom-react";
import { CommandId, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { randomUUID } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { forkMemory } from "../../state/forkMemory";
import { useAtomCommand } from "../../state/use-atom-command";
import { ForkDecisionInbox } from "../fork/ForkDecisionInbox";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { ScopedSwitch } from "./ScopedSwitch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { useSearchableSetting } from "./settingsSearch";
import { ForkCoordinatorAccounts } from "./ForkCoordinatorAccounts";
import { Button } from "../ui/button";
import { Select, SelectTrigger, SelectValue, SelectPopup, SelectItem } from "../ui/select";

export function ForkThreadTools() {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projects = useProjects().filter((project) => project.archivedAt == null);
  const [scopeKey, setScopeKey] = useState("");
  const environments = [...new Set(projects.map((project) => project.environmentId))];
  const scopes = [
    ...projects.map((project) => ({
      key: `${project.environmentId}/${project.id}`,
      environmentId: project.environmentId,
      projectId: project.id,
      title: project.title,
    })),
    ...environments.map((environmentId) => ({
      key: `${environmentId}/all`,
      environmentId,
      projectId: null,
      title: gt`All projects`,
    })),
  ];
  const selected = scopes.find((scope) => scope.key === scopeKey) ?? scopes[0];
  if (!selected)
    return (
      <>
        {primaryEnvironmentId ? (
          <>
            <ForkCoordinatorAccounts environmentId={primaryEnvironmentId} />
            <DreamSettings />
            <AutomaticMemoryCapture environmentId={primaryEnvironmentId} />
          </>
        ) : null}
        <p className="text-sm text-muted-foreground">
          <T>Add a project to use coordinators and Dream.</T>
        </p>
      </>
    );
  return (
    <div className="space-y-6">
      <ForkCoordinatorAccounts
        key={selected.environmentId}
        environmentId={selected.environmentId}
      />
      <DreamSettings />
      <AutomaticMemoryCapture environmentId={selected.environmentId} />
      <div className="max-w-sm">
        <label className="mb-2 block text-sm font-medium" htmlFor="fork-project">
          <T>Project</T>
        </label>
        <Select
          value={selected.key}
          onValueChange={(value) => {
            if (value) setScopeKey(value);
          }}
        >
          <SelectTrigger id="fork-project">
            <SelectValue>{selected.title}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {scopes.map((scope) => (
              <SelectItem key={scope.key} value={scope.key}>
                {scope.title}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      {selected.projectId ? (
        <CoordinatorControls
          key={`coordinator:${selected.key}`}
          environmentId={selected.environmentId}
          projectId={selected.projectId}
        />
      ) : null}
      <section className="space-y-3" aria-label={gt`Inbox`}>
        <h2 className="text-lg font-medium">
          <T>Inbox</T>
        </h2>
        {selected.projectId === null && selected.environmentId === primaryEnvironmentId ? (
          <Link to="/inbox" className="text-sm underline">
            {gt`Inbox`}
          </Link>
        ) : (
          <ForkDecisionInbox
            key={`${selected.environmentId}:${selected.projectId ?? ""}`}
            environmentId={selected.environmentId}
            projectId={selected.projectId}
          />
        )}
      </section>
    </div>
  );
}

function DreamSettings() {
  const gt = useGT();
  const settings = useScopedSettings();
  const update = useUpdateScopedSettings();
  const setting = useSearchableSetting();
  const automatic = setting("automatic-dreams");
  const permission = setting("codex-dream-submission");
  return (
    <>
      <SettingsRow
        {...automatic}
        serverScoped
        settingKeys={["forkAutomaticDreams"]}
        description={gt`After 30 quiet minutes and at least three finished runs, the coordinator’s model reviews memory, at most once a day per project.`}
        control={
          <ScopedSwitch
            settingKeys={["forkAutomaticDreams"]}
            aria-label={automatic.title}
            checked={settings.forkAutomaticDreams}
            onCheckedChange={(value) => update({ forkAutomaticDreams: value })}
          />
        }
      />
      <SettingsRow
        {...permission}
        serverScoped
        settingKeys={["forkCodexDreamSubmission"]}
        description={gt`Codex can submit suggestions without asking. A scheduled review can archive one exact duplicate. You can undo it. Your Codex restrictions still apply.`}
        control={
          <ScopedSwitch
            settingKeys={["forkCodexDreamSubmission"]}
            aria-label={permission.title}
            checked={settings.forkCodexDreamSubmission}
            onCheckedChange={(value) => update({ forkCodexDreamSubmission: value })}
          />
        }
      />
    </>
  );
}

function AutomaticMemoryCapture({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canEdit = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const update = useUpdateEnvironmentSettings(environmentId);
  const title = gt`Automatic memory capture`;
  return (
    <SettingsRow
      title={title}
      description={gt`When a run finishes, your text generation model saves what agents learned. Every change is recorded and can be undone.`}
      control={
        <Switch
          aria-label={title}
          disabled={!canEdit || !settings}
          checked={settings?.forkAutomaticMemoryCapture ?? false}
          onCheckedChange={(value) => update({ forkAutomaticMemoryCapture: value })}
        />
      }
    />
  );
}

function CoordinatorControls({
  environmentId,
  projectId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
}) {
  const gt = useGT();
  const dream = useAtomCommand(forkMemory.startDream, { label: "start Dream review" });
  const canDream = useAtomValue(forkMemory.startDream.permissionAtom(environmentId));
  const open = useAtomCommand(forkMemory.openCoordinator, { label: "open coordinator" });
  const allowed = useAtomValue(forkMemory.openCoordinator.permissionAtom(environmentId));
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enter = async (global: boolean) => {
    if (busy || !allowed) return;
    setBusy(true);
    setError(null);
    const result = await open({
      environmentId,
      input: global ? { global } : { projectId, global },
    });
    setBusy(false);
    if (result._tag === "Success")
      await navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: result.value.threadId },
      });
    else setError(String(squashAtomCommandFailure(result)));
  };
  const startDream = async () => {
    if (busy || !canDream) return;
    setBusy(true);
    setError(null);
    const result = await dream({
      environmentId,
      input: { projectId, commandId: CommandId.make(randomUUID()) },
    });
    setBusy(false);
    if (result._tag === "Success")
      await navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: result.value.threadId },
      });
    else setError(String(squashAtomCommandFailure(result)));
  };
  return (
    <section className="space-y-3 rounded-xl border p-5" aria-label={gt`Coordinators`}>
      <div className="flex flex-wrap gap-3">
        <Button disabled={!allowed || busy} onClick={() => void enter(false)}>
          <T>Open project coordinator</T>
        </Button>
        <Button variant="outline" disabled={!allowed || busy} onClick={() => void enter(true)}>
          <T>Open main coordinator</T>
        </Button>
        <Button variant="outline" disabled={busy || !canDream} onClick={() => void startDream()}>
          <T>Dream about this project</T>
        </Button>
      </div>
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
