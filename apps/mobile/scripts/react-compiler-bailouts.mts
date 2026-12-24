import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

const mobileRoot = NodePath.resolve(import.meta.dirname, "..");
const requireFromMobile = NodeModule.createRequire(NodePath.join(mobileRoot, "package.json"));
const babel: {
  transformFileSync: (file: string, options: Record<string, unknown>) => unknown;
} = requireFromMobile("@babel/core");

// Use Metro's iOS release flags; experiments.reactCompiler enables supportsReactCompiler.
const metroCaller = {
  name: "metro",
  bundler: "metro",
  platform: "ios",
  isDev: false,
  isServer: false,
  isNodeModule: false,
  supportsStaticESM: true,
  supportsReactCompiler: true,
};

type CompilerLoc = { readonly start?: { readonly line?: number } } | null;

interface CompilerEvent {
  readonly kind: string;
  readonly detail?: {
    readonly options?: {
      readonly category?: string;
      readonly reason?: string;
      readonly loc?: CompilerLoc;
      readonly details?: readonly { readonly loc?: CompilerLoc }[];
    };
  };
}

// babel.config.js is the file Metro loads; the logger rides on the preset's
// own react-compiler option so the plugin runs with Metro's exact settings.
export function compileLikeMetro(
  file: string,
  events: CompilerEvent[],
  output: Record<string, unknown>,
) {
  const babelConfig = requireFromMobile("./babel.config.js")({ cache: () => {} });
  const presets = babelConfig.presets.map(([name, options]: [string, object]) =>
    name === "babel-preset-expo"
      ? [
          requireFromMobile.resolve(name),
          {
            ...options,
            "react-compiler": {
              logger: { logEvent: (_: string, event: CompilerEvent) => events.push(event) },
            },
          },
        ]
      : [name, options],
  );
  return babel.transformFileSync(NodePath.join(mobileRoot, file), {
    babelrc: false,
    configFile: false,
    cwd: mobileRoot,
    plugins: babelConfig.plugins,
    presets,
    caller: metroCaller,
    code: false,
    ...output,
  });
}

function compilerBailouts(file: string): string[] {
  const events: CompilerEvent[] = [];
  compileLikeMetro(file, events, {});
  return events
    .filter((event) => event.kind === "CompileError" || event.kind === "CompileSkip")
    .map(
      (event) =>
        `line ${(event.detail?.options?.loc ?? event.detail?.options?.details?.[0]?.loc)?.start?.line ?? "?"}: ${event.detail?.options?.category ?? event.kind} ${event.detail?.options?.reason ?? ""}`,
    );
}

export interface CompileResult {
  readonly file: string;
  readonly bailouts?: readonly string[];
  readonly error?: string;
}

const WORKER_FILES_KEY = "reactCompilerFiles";

/** Babel compiles synchronously, so one thread needs minutes for the whole app. */
export async function compileInWorkers(files: readonly string[]) {
  const count = Math.min(4, NodeOS.availableParallelism(), files.length);
  const results = new Map<string, CompileResult>();
  await Promise.all(
    Array.from(
      { length: count },
      (_, index) =>
        new Promise<void>((resolve, reject) => {
          const worker = new NodeWorkerThreads.Worker(new URL(import.meta.url), {
            workerData: { [WORKER_FILES_KEY]: files.filter((_, at) => at % count === index) },
          });
          worker.on("message", (result: CompileResult) => results.set(result.file, result));
          worker.on("error", reject);
          worker.on("exit", (code) =>
            code === 0 ? resolve() : reject(new Error(`Compile worker exited with ${code}`)),
          );
        }),
    ),
  );
  return results;
}

// Vitest may itself run tests in worker threads, so the key tells the two apart.
const workerFiles: unknown = NodeWorkerThreads.workerData?.[WORKER_FILES_KEY];
if (Array.isArray(workerFiles)) {
  for (const file of workerFiles) {
    let result: CompileResult;
    try {
      result = { file, bailouts: compilerBailouts(file) };
    } catch (error) {
      result = { file, error: String(error) };
    }
    NodeWorkerThreads.parentPort?.postMessage(result);
  }
}
