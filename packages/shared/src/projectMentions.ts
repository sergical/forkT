const spaced = (title: string) => title.replace(/(?<=\S)[ \t_-]+(?=\S)/g, " ");

// A name in a link, a file/skill/model query or literal code isn't a project reference.
const literal = /`[^`\n]*`?|@"[^"\n]*"?|(?:https?:\/\/|model:|[@$])\S+/iu;
const beforeName = /(?<![\p{L}\p{M}\p{N}_.@#$/\\-])/u;
const afterName = /(?![\p{L}\p{M}\p{N}_@/\\-]|\.[\p{L}\p{N}])/u;

export function createProjectMatcher<T extends { readonly title: string }>(projects: readonly T[]) {
  const titles = new Map<string, T | null>();
  const aliases = new Map<string, T | null>();
  for (const project of projects) {
    const title = project.title.toLowerCase().trim();
    if (!/[\p{L}\p{N}]/u.test(title) || /^[a-z0-9]$/.test(title)) continue;
    titles.set(title, titles.has(title) ? null : project);
    const alias = spaced(title);
    aliases.set(alias, aliases.has(alias) ? null : project);
  }
  if (titles.size === 0) return null;

  // Include ambiguous names so a shorter prefix can't win when the full name is shared.
  const names = [...aliases.keys()]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll(" ", "[ \\t_-]+"));
  const pattern = new RegExp(
    `${literal.source}|${beforeName.source}(${names.join("|")})${afterName.source}`,
    "giu",
  );
  return (text: string) => {
    const matches = [];
    for (const match of text.matchAll(pattern)) {
      if (!match[1]) continue;
      const name = match[1].toLowerCase();
      const project = titles.has(name) ? titles.get(name) : aliases.get(spaced(name));
      if (project) matches.push({ start: match.index, length: match[0].length, project });
    }
    return matches;
  };
}
