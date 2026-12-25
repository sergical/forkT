import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { type ReactPortal, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";

import { createProjectMatcher } from "@t3tools/client-runtime/composer-editor/mentions";
import { projectColor } from "~/projectIdentity";
import { environmentProjects } from "~/state/projects";
import { textDirection } from "~/textDirection";
import { ProjectIconPreview } from "./ProjectFavicon";
import { JevProjectSuggestions } from "./JevProjectSuggestions";

const activeProjects = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    get(environmentProjects.projectsAtom).filter(
      (p) => p.environmentId === environmentId && !p.isScratch && p.archivedAt == null,
    ),
  ),
);

const key = new PluginKey<DecorationSet>("composer-projects");

function projectPlugin(
  editor: Editor,
  projects: readonly EnvironmentProject[],
  showIcons: (icons: ReactPortal[]) => void,
) {
  const match = createProjectMatcher(projects);
  if (!match) return null;

  const icons = new Map<Node, ReactPortal>();
  let nextId = 0;
  let iconsChanged = false;
  function projectIcon(pos: number, project: EnvironmentProject, dir: string) {
    return Decoration.widget(
      pos,
      (view) => {
        const slot = view.dom.ownerDocument.createElement("span");
        slot.className = "composer-project-icon";
        slot.dir = dir;
        slot.setAttribute("aria-hidden", "true");
        icons.set(
          slot,
          createPortal(
            <ProjectIconPreview project={project} className="size-[1em]" />,
            slot,
            String(nextId++),
          ),
        );
        iconsChanged = true;
        return slot;
      },
      {
        key: project.id,
        ignoreSelection: true,
        destroy(slot) {
          icons.delete(slot);
          iconsChanged = true;
        },
      },
    );
  }
  // Batch a whole paste or draft switch into one render after ProseMirror reconciles its widgets.
  function updateIcons() {
    if (!iconsChanged) return;
    iconsChanged = false;
    showIcons([...icons.values()]);
  }

  // ProseMirror shares unchanged text nodes between edits, including across undo.
  const cache = new WeakMap<ProseMirrorNode, ReturnType<typeof match>>();
  const decorate = (doc: ProseMirrorNode) => {
    const decorations: Decoration[] = [];
    doc.descendants((node, pos) => {
      if (node.type.spec.code) return false;
      if (!node.isText || node.marks.some((mark) => mark.type.spec.code)) return;
      let matches = cache.get(node);
      if (!matches) {
        matches = match(node.text!);
        cache.set(node, matches);
      }
      for (const { start, length, project } of matches) {
        const icon = project.projectIcon;
        const color = icon && icon.kind !== "emoji" ? icon.color : projectColor(project.title);
        const dir = textDirection(project.title) ?? "ltr";
        const from = pos + start;
        decorations.push(
          projectIcon(from, project, dir),
          Decoration.inline(from, from + length, {
            class: "composer-project-name",
            dir,
            style: `--project-color:light-dark(var(--color-${color}-600),var(--color-${color}-400))`,
            title: project.title,
          }),
        );
      }
    });
    return DecorationSet.create(doc, decorations);
  };

  return new Plugin<DecorationSet>({
    key,
    view() {
      updateIcons();
      return { update: updateIcons };
    },
    state: {
      init: (_, state) => decorate(state.doc),
      apply(tr, old) {
        if (!tr.docChanged && !tr.getMeta(key)) return old;
        // Moving or inserting an icon beside an IME's preedit can interrupt composition.
        return editor.view.composing ? old.map(tr.mapping, tr.doc) : decorate(tr.doc);
      },
    },
    props: {
      decorations: (state) => key.getState(state),
      handleDOMEvents: {
        compositionend(view) {
          view.dom.ownerDocument.defaultView?.requestAnimationFrame(() => {
            if (!view.isDestroyed && !view.composing && key.getState(view.state)) {
              view.dispatch(view.state.tr.setMeta(key, true));
            }
          });
          return false;
        },
      },
    },
  });
}

export function ComposerProjectHighlights({
  editor,
  environmentId,
  suggestProjects,
}: {
  editor: Editor;
  environmentId: EnvironmentId;
  suggestProjects: boolean;
}) {
  const active = useAtomValue(activeProjects(environmentId));
  const [icons, setIcons] = useState<ReactPortal[]>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes the live project catalog with the ProseMirror view
  useLayoutEffect(() => {
    const plugin = projectPlugin(editor, active, setIcons);
    if (!plugin) return;
    editor.registerPlugin(plugin);
    return () => {
      editor.unregisterPlugin(key);
      setIcons([]);
    };
  }, [editor, active]);
  return (
    <>
      {icons}
      {suggestProjects && active.length > 0 ? (
        <JevProjectSuggestions
          key={environmentId}
          editor={editor}
          environmentId={environmentId}
          projects={active}
        />
      ) : null}
    </>
  );
}
