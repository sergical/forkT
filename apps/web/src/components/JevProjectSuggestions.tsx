import {
  FORK_JEV_MAX_PROJECTS,
  FORK_JEV_MAX_TEXT,
  FORK_JEV_MAX_TITLE,
} from "@t3tools/contracts/forkCoordinator";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { Editor, EditorEvents } from "@tiptap/core";
import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Selection } from "@tiptap/pm/state";
import { T, useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { createProjectMatcher } from "@t3tools/client-runtime/composer-editor/mentions";
import { serverEnvironment } from "~/state/server";
import { forkMemory } from "~/state/forkMemory";
import { useAtomCommand } from "~/state/use-atom-command";
import { ProjectIconPreview } from "./ProjectFavicon";
import { Button } from "./ui/button";

// Only prose leaves the editor. Never expand file, terminal, citation or other context nodes.
function draftProse(doc: ProseMirrorNode) {
  let text = "";
  doc.descendants((node) => {
    if (text.length >= FORK_JEV_MAX_TEXT) return false;
    if (node.isBlock || !node.isText || node.marks.some((m) => m.type.spec.code)) {
      text += " ";
      return !node.type.spec.code && !node.isAtom;
    }
    text += node.text;
    return false;
  });
  return text.trim().slice(0, FORK_JEV_MAX_TEXT);
}

type Suggestions = readonly EnvironmentProject[] | "invalid-key" | "unavailable";
const empty: Suggestions = [];
const addedProject = "jev-added-project";

function addProject(editor: Editor, project: EnvironmentProject) {
  const { schema, tr } = editor.state;
  const end = Selection.atEnd(tr.doc).$from;
  const label = `(${project.title})`;
  closeHistory(tr).setMeta(addedProject, project.id);
  if (end.parent.type.spec.code) {
    const paragraph = schema.nodes.paragraph!.create(null, schema.text(label));
    tr.insert(tr.doc.content.size, paragraph);
  } else {
    const space = end.parentOffset > 0 && !/\s$/u.test(end.nodeBefore?.text ?? "");
    tr.insert(end.pos, schema.text(space ? ` ${label}` : label));
  }
  editor.view.dispatch(tr.setSelection(Selection.atEnd(tr.doc)).scrollIntoView());
  editor.view.focus();
}

export function JevProjectSuggestions({
  editor,
  environmentId,
  projects,
}: {
  editor: Editor;
  environmentId: EnvironmentId;
  projects: readonly EnvironmentProject[];
}) {
  const gt = useGT();
  const permission = useAtomValue(forkMemory.suggestProjects.permissionAtom(environmentId));
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.forkJev === true,
  );
  const allowed = permission && supported;
  const suggest = useAtomCommand(forkMemory.suggestProjects, { reportFailure: false });
  const [suggestions, setSuggestions] = useState<Suggestions>(empty);
  const request = useEffectEvent(async (signal: AbortSignal, text: string, titles: string[]) => {
    const result = await suggest({ environmentId, input: { text, titles } }, { signal });
    return result._tag === "Success" ? result.value : ("unavailable" as const);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listen to live editor changes only, never a restored draft or a settings change
  useEffect(() => {
    if (!allowed) return;
    const counts = new Map<string, number>();
    for (const { title } of projects) {
      const key = title.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const candidates = projects
      .filter(
        ({ title }) => title.length <= FORK_JEV_MAX_TITLE && counts.get(title.toLowerCase()) === 1,
      )
      .slice(0, FORK_JEV_MAX_PROJECTS);
    if (candidates.length === 0) return;
    const titles = candidates.map(({ title }) => title);
    const match = createProjectMatcher(projects);
    const dom = editor.view.dom;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: AbortController | undefined;
    let last: { text: string; suggestions: readonly EnvironmentProject[] } | undefined;
    let rejected = false;
    const cancel = () => {
      clearTimeout(timer);
      pending?.abort();
      pending = undefined;
    };
    const change = ({ transaction }: EditorEvents["transaction"]) => {
      if (!transaction.docChanged) return;
      cancel();
      const added = transaction.getMeta(addedProject);
      if (added) {
        setSuggestions((prev) =>
          typeof prev === "string" ? empty : prev.filter((p) => p.id !== added),
        );
        return;
      }
      setSuggestions(empty);
      if (
        rejected ||
        !editor.isFocused ||
        transaction.getMeta("preventUpdate") ||
        transaction.getMeta("addToHistory") === false ||
        isHistoryTransaction(transaction)
      )
        return;
      const doc = editor.state.doc;
      timer = setTimeout(async () => {
        if (!editor.isFocused || editor.view.composing || editor.state.doc !== doc) return;
        const text = draftProse(doc);
        if (text.length < 5) return;
        if (text === last?.text) {
          setSuggestions(last.suggestions);
          return;
        }
        const named = new Set(match?.(text).map((m) => m.project));
        if (candidates.every((project) => named.has(project))) return;
        pending = new AbortController();
        const { signal } = pending;
        const result = await request(signal, text, titles);
        if (signal.aborted || editor.isDestroyed || editor.state.doc !== doc) return;
        if (typeof result === "string") {
          rejected = result === "invalid-key";
          setSuggestions(result);
          return;
        }
        const suggestions = result.flatMap((index) => {
          const project = candidates[index];
          return project && !named.has(project) ? [project] : [];
        });
        last = { text, suggestions };
        setSuggestions(suggestions);
      }, 900);
    };
    editor.on("transaction", change);
    editor.on("blur", cancel);
    dom.addEventListener("compositionstart", cancel);
    return () => {
      cancel();
      setSuggestions(empty);
      editor.off("transaction", change);
      editor.off("blur", cancel);
      dom.removeEventListener("compositionstart", cancel);
    };
  }, [editor, projects, allowed]);

  if (!allowed || suggestions.length === 0) return null;
  return (
    <div
      className="col-start-1 row-start-2 mt-2 flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground"
      aria-live="polite"
    >
      {typeof suggestions === "string" ? (
        <Link to="/settings/labs" className="hover:underline">
          {suggestions === "invalid-key"
            ? gt`Check your TypeSafe API key in Labs`
            : gt`Jev suggestions unavailable`}
        </Link>
      ) : (
        <>
          <T>Suggested by Jev</T>
          {suggestions.map((project) => (
            <Button
              key={project.id}
              size="xs-pill"
              variant="outline"
              type="button"
              aria-label={gt`Add ${{ project: project.title }} to draft`}
              onClick={() => addProject(editor, project)}
            >
              <ProjectIconPreview project={project} className="size-3" />
              <span className="max-w-32 truncate">{project.title}</span>
              <PlusIcon aria-hidden="true" className="size-3" />
            </Button>
          ))}
        </>
      )}
    </div>
  );
}
