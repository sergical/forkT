// Where forkT's own lint rules apply. vite.config.ts spreads this list at the end of its overrides,
// so a new fork rule or path never touches that upstream file again. The rules are in fork-rules.ts.

// Files only forkT has. A new fork file is covered when it follows the naming: `Fork*`/`fork*`
// file names, or one of these folders.
const forkOnlyFiles = [
  "{apps,packages}/**/[Ff]ork[A-Z]*.{ts,tsx}",
  "apps/web/src/components/fork/**",
  "apps/server/src/persistence/ForkMigrations/**",
  "apps/server/src/mcp/toolkits/memory/**",
  "evals/{memory-capture,memory-recall,recommended-pick}/**",
  "scripts/scenarios/fork-*.ts",
];
// Upstream's "fork a thread" button, not forkT code.
const upstreamFilesNamedFork = ["apps/mobile-nitro/src/features/thread/ForkButton.tsx"];

export const forkLintOverrides = [
  {
    // Same files reactCompilerCoverage.test.ts compiles; lint reports the bailout at the line.
    files: ["apps/web/src/**/*.{ts,tsx}", "apps/mobile/src/**/*.{ts,tsx}"],
    excludeFiles: [
      "**/*.{test,browser,story}.{ts,tsx}",
      // Upstream's file. The compiler already skips OpenCommandPaletteDialog without a diagnostic,
      // with or without its try/finally, so the coverage test passes. Drop this when upstream fixes it.
      "apps/web/src/components/CommandPalette.tsx",
    ],
    rules: { "t3code/no-react-compiler-try-bailout": "error" as const },
  },
  {
    files: forkOnlyFiles,
    excludeFiles: upstreamFilesNamedFork,
    rules: { "typescript/no-explicit-any": "error" as const },
  },
  {
    // Tests build partial doubles with a double cast, as upstream's tests do.
    files: forkOnlyFiles,
    excludeFiles: [...upstreamFilesNamedFork, "**/*.test.{ts,tsx}"],
    rules: { "t3code/no-unexplained-double-cast": "error" as const },
  },
];

// English-only files that `t3code/no-untranslated-copy` skips until their copy is wrapped and
// translated. Every other fork component is checked. Shrink this list; never add a folder.
export const forkUntranslatedCopyExemptions = [
  "apps/web/src/components/fork/ForkOnboarding.tsx",
  "apps/web/src/components/fork/ForkPage.tsx",
];
