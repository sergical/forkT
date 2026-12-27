// oxlint-disable effecttsgo/node-builtin-import -- worker threads and native watches implement the platform file system boundary.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { rawAsset } from "./rawAsset.ts";

// macOS closes a folder watch synchronously and waits for the system's fseventsd, which a busy
// machine can hold for over a minute. A worker owns the watches, so only the worker waits.

interface Watch {
  readonly onEvent: (event: string, filename: string | null) => void;
  readonly onError: (error: unknown) => void;
  readonly onReady?: (() => void) | undefined;
}

type FromWorker =
  | { readonly type: "ready"; readonly id: number }
  | {
      readonly type: "event";
      readonly id: number;
      readonly event: string;
      readonly filename: string | null;
    }
  | { readonly type: "error"; readonly id: number; readonly error: unknown };

const workerSource = rawAsset("watch.raw.cjs");
const watches = new Map<number, Watch>();
let nextId = 0;
let current: NodeWorkerThreads.Worker | undefined;

const startWorker = () => {
  const worker = new NodeWorkerThreads.Worker(workerSource, { eval: true });
  worker.on("message", (message: FromWorker) => {
    const watch = watches.get(message.id);
    if (message.type === "event") watch?.onEvent(message.event, message.filename);
    else if (message.type === "ready") watch?.onReady?.();
    else watch?.onError(message.error);
  });
  // The next watch starts a new worker; the ones this worker held have to be opened again.
  const fail = (error: unknown) => {
    if (current !== worker) return;
    current = undefined;
    const lost = [...watches.values()];
    watches.clear();
    for (const watch of lost) watch.onError(error);
  };
  worker.on("error", fail);
  worker.on("exit", () => fail(new Error("The file watcher thread exited.")));
  worker.unref();
  return worker;
};

/** Watches `path` off this thread. The returned function closes the watch without waiting. */
const watchOffThread = (path: string, recursive: boolean, watch: Watch) => {
  const id = nextId++;
  const worker = (current ??= startWorker());
  watches.set(id, watch);
  worker.postMessage({ id, path, recursive }, []);
  return () => {
    if (watches.delete(id)) worker.postMessage({ id }, []);
  };
};

/** `fs.watch` for one folder, off this thread on macOS. */
export const watchDirectory = (
  directory: string,
  listener: (event: string, filename: string | null) => void,
) => {
  if (HostProcess.Platform.defaultValue() !== "darwin") return NodeFS.watch(directory, listener);
  const watcher = new NodeEvents.EventEmitter();
  const close = watchOffThread(directory, false, {
    onEvent: listener,
    onError: (error) => watcher.emit("error", error),
  });
  return Object.assign(watcher, { close });
};

const register: FileSystem.WatchBackend["Service"]["register"] = (path, info, options) =>
  Option.some(
    Stream.callback<FileSystem.WatchEvent, PlatformError.PlatformError>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const directory = info.type === "Directory" ? path : NodePath.dirname(path);
          return watchOffThread(path, options?.recursive ?? false, {
            onEvent: (event, filename) => {
              if (!filename) return;
              if (event === "change") {
                Queue.offerUnsafe(queue, { _tag: "Update", path: filename });
                return;
              }
              NodeFS.stat(NodePath.resolve(directory, filename), (error) =>
                Queue.offerUnsafe(queue, { _tag: error ? "Remove" : "Create", path: filename }),
              );
            },
            onError: (cause) =>
              Queue.failCauseUnsafe(
                queue,
                Cause.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "watch",
                    pathOrDescriptor: path,
                    cause,
                  }),
                ),
              ),
            // Callers trust cached state from here on, so this waits for the watch to exist.
            onReady: options?.onReady,
          });
        }),
        (close) => Effect.sync(close),
      ),
    ),
  );

/** The given file system, with its watches off this thread on macOS. */
export const layer = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    if ((yield* HostProcess.Platform) !== "darwin") return fileSystem;
    return FileSystem.make({
      ...fileSystem,
      watch: (path, options) =>
        fileSystem
          .watch(path, options)
          .pipe(Stream.provideService(FileSystem.WatchBackend, { register })),
    });
  }),
);
