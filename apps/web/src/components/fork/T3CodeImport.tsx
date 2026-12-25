import { CommandId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  AuthOrchestrationOperateScope,
  AuthFilesystemReadScope,
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
} from "@t3tools/contracts/auth";
import { type T3CodeFolder } from "@t3tools/contracts/agentSessions";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { normalizeProjectPathForComparison } from "@t3tools/client-runtime/state/projects";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";
import { useContext, useRef, useState } from "react";

import { newProjectId } from "../../lib/utils";
import { agentSessionScan } from "../../state/agentSessions";
import { useProjects } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";

export function useProviderImport(environmentId: EnvironmentId) {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const read = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const write = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const manage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: true });
  const available = config?.environment.capabilities.forkProviderImport && read && write && manage;
  const run = async () => {
    const result = await update({
      environmentId,
      input: { patch: {}, importT3CodeProviders: true },
    });
    if (result._tag !== "Success") return null;
    await refresh({ environmentId, input: { fresh: true } });
    return result.value.providerInstances;
  };
  return { available, run };
}

export function T3ProviderImport({ environmentId }: { environmentId: EnvironmentId }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [imported, setImported] = useState(false);
  const providers = useProviderImport(environmentId);
  if (!providers.available) return null;
  const submit = async () => {
    setBusy(true);
    const result = await providers.run();
    setBusy(false);
    if (result) setImported(true);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) {
          setOpen(next);
          if (next) setImported(false);
        }
      }}
    >
      <DialogTrigger render={<Button size="sm-touch" variant="outline" />}>
        <T>Import providers</T>
      </DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Import providers from T3 Code</T>
          </DialogTitle>
          <DialogDescription>
            {imported ? (
              <T>Provider settings imported. Check for accounts that need sign-in.</T>
            ) : (
              <T>
                Bring in providers and model preferences from this computer. Your forkT choices stay
                in place. Sign-ins and environment variables stay in T3 Code.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter variant="bare">
          <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>
            {imported ? <T>Done</T> : <T>Cancel</T>}
          </Button>
          {!imported && (
            <Button disabled={busy} aria-busy={busy} onClick={() => void submit()}>
              {busy ? <T>Importing…</T> : <T>Import providers</T>}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function T3CodeImport({ environmentId }: { environmentId: EnvironmentId }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) setOpen(next);
      }}
    >
      <DialogTrigger render={<Button size="sm" variant="outline" disabled={!allowed} />}>
        <T>Import from T3 Code</T>
      </DialogTrigger>
      {open && (
        <FolderPicker
          key={environmentId}
          environmentId={environmentId}
          busy={busy}
          setBusy={setBusy}
          close={() => setOpen(false)}
        />
      )}
    </Dialog>
  );
}

function folderTitle(folder: T3CodeFolder) {
  if (folder.kind === "project") return folder.title;
  return `${folder.title} · ${folder.branch ?? folder.path.split(/[\\/]/).at(-1)}`;
}

function FolderPicker({
  environmentId,
  busy,
  setBusy,
  close,
}: {
  environmentId: EnvironmentId;
  busy: boolean;
  setBusy: (value: boolean) => void;
  close: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const registry = useContext(RegistryContext);
  const atom = agentSessionScan({ environmentId, input: { source: "t3Code" } });
  const result = useAtomValue(atom);
  const data = AsyncResult.getOrElse(result, () => null);
  const projects = useProjects();
  const added = new Set(
    projects
      .filter((p) => p.environmentId === environmentId)
      .map((p) => normalizeProjectPathForComparison(p.workspaceRoot)),
  );
  const create = useAtomCommand(projectEnvironment.create);
  const [selected, select] = useState(new Set<string>());
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(50);
  const attempts = useRef(new Map<string, ReturnType<typeof newProjectId>>());
  const available = (data?.t3CodeFolders ?? []).filter(
    (folder) => !added.has(normalizeProjectPathForComparison(folder.path)),
  );
  const query = filter.trim().toLowerCase();
  const matches = available.filter((folder) =>
    (folderTitle(folder) + " " + folder.path).toLowerCase().includes(query),
  );
  const picked = available.filter((folder) => selected.has(folder.path));
  async function importSelected() {
    for (const folder of picked) {
      const projectId = attempts.current.get(folder.path) ?? newProjectId();
      attempts.current.set(folder.path, projectId);
      const response = await create({
        environmentId,
        input: {
          projectId,
          commandId: CommandId.make(`forkt:import-project:${projectId}`),
          title: folderTitle(folder),
          workspaceRoot: folder.path,
          createWorkspaceRootIfMissing: false,
          defaultModelSelection: null,
        },
      });
      if (response._tag !== "Success") return;
      select((prev) => {
        const next = new Set(prev);
        next.delete(folder.path);
        return next;
      });
    }
    close();
  }

  function add() {
    if (busy || !picked.length) return;
    setBusy(true);
    void importSelected().finally(() => setBusy(false));
  }
  return (
    <DialogPopup>
      <DialogHeader>
        <DialogTitle>
          <T>Import from T3 Code</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Choose existing projects or worktrees. Each opens as a project in forkT using the files
            and branch already on disk. Conversations stay in T3 Code.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="min-h-32">
        {result._tag === "Failure" ? (
          <div role="alert">
            {formatEnvironmentQueryError(result.cause, messages)}{" "}
            <Button size="sm" variant="outline" onClick={() => registry.refresh(atom)}>
              <T>Retry</T>
            </Button>
          </div>
        ) : data === null ? (
          <p role="status">
            <T>Loading…</T>
          </p>
        ) : data.t3CodeFolders === undefined ? (
          <p>
            <T>Update forkT on this computer to import from T3 Code.</T>
          </p>
        ) : !available.length ? (
          <p>
            <T>No new T3 Code projects or worktrees found on this computer.</T>
          </p>
        ) : (
          <div className="grid gap-2">
            <Input
              aria-label={gt`Search folders`}
              placeholder={gt`Search folders`}
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setLimit(50);
              }}
            />
            <div className="max-h-[45vh] overflow-y-auto">
              {matches.slice(0, limit).map((folder) => (
                <label
                  key={folder.path}
                  className="flex items-center gap-2 rounded-md p-2 hover:bg-muted/40"
                >
                  <Checkbox
                    checked={selected.has(folder.path)}
                    disabled={busy}
                    onCheckedChange={(checked) =>
                      select((prev) => {
                        const next = new Set(prev);
                        if (checked) next.add(folder.path);
                        else next.delete(folder.path);
                        return next;
                      })
                    }
                  />
                  <span className="min-w-0">
                    <span className="block text-sm">{folderTitle(folder)}</span>
                    <span className="block break-all text-xs text-muted-foreground">
                      {folder.path}
                    </span>
                  </span>
                </label>
              ))}
              {!matches.length && (
                <p>
                  <T>No matching folders.</T>
                </p>
              )}
              {matches.length > limit && (
                <Button size="sm" variant="ghost" onClick={() => setLimit(limit + 50)}>
                  <T>Show more</T>
                </Button>
              )}
            </div>
          </div>
        )}
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" disabled={busy} onClick={close}>
          <T>Cancel</T>
        </Button>
        <Button disabled={busy || !picked.length} onClick={add}>
          {gt`Import selected (${{ count: picked.length }})`}
        </Button>
      </DialogFooter>
    </DialogPopup>
  );
}
