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

interface CompileResult {
  readonly file: string;
  readonly bailouts: readonly string[];
  readonly error?: string;
}

interface CompileWorker {
  readonly thread: NodeWorkerThreads.Worker;
  readonly pending: Map<string, PromiseWithResolvers<readonly string[]>>;
}

const IS_COMPILE_WORKER = "isReactCompilerWorker";
const workers: CompileWorker[] = [];

function startWorker(): CompileWorker {
  const pending: CompileWorker["pending"] = new Map();
  const thread = new NodeWorkerThreads.Worker(new URL(import.meta.url), {
    workerData: { [IS_COMPILE_WORKER]: true },
  });
  thread.unref();
  thread.on("message", ({ file, bailouts, error }: CompileResult) => {
    const request = pending.get(file);
    pending.delete(file);
    if (error === undefined) request?.resolve(bailouts);
    else request?.reject(new Error(error));
  });
  thread.on("error", (error) => {
    for (const request of pending.values()) request.reject(error);
  });
  const worker = { thread, pending };
  workers.push(worker);
  return worker;
}

/** Compiles on up to four threads: Babel is synchronous, so one needs minutes for the whole app. */
export function compileInWorker(file: string): Promise<readonly string[]> {
  const idlest = workers.toSorted((a, b) => a.pending.size - b.pending.size)[0];
  const limit = Math.min(4, NodeOS.availableParallelism());
  const worker =
    idlest && (idlest.pending.size === 0 || workers.length >= limit) ? idlest : startWorker();
  const request = Promise.withResolvers<readonly string[]>();
  worker.pending.set(file, request);
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread has no origin.
  worker.thread.postMessage(file);
  return request.promise;
}

// Vitest may itself run tests in worker threads, so the key tells the two apart.
if (NodeWorkerThreads.workerData?.[IS_COMPILE_WORKER] === true) {
  NodeWorkerThreads.parentPort?.on("message", (file: string) => {
    let result: CompileResult;
    try {
      result = { file, bailouts: compilerBailouts(file) };
    } catch (error) {
      result = { file, bailouts: [], error: String(error) };
    }
    NodeWorkerThreads.parentPort?.postMessage(result);
  });
}
