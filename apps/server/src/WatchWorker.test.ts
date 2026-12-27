import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as WatchWorker from "./WatchWorker.ts";

const layer = WatchWorker.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
);

it.live("macOS folder watches report changes without a native watch on the server's thread", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const seen = yield* fs.watch(directory).pipe(
      Stream.filter((event) => event.path === "HEAD"),
      Stream.runHead,
      Effect.forkChild,
    );
    // The watch arms some time after it opens, so write until it reports.
    yield* fs
      .writeFileString(path.join(directory, "HEAD"), "main")
      .pipe(Effect.repeat({ while: () => seen.pollUnsafe() === undefined }));
    expect(yield* Fiber.join(seen)).toMatchObject({ value: { path: "HEAD" } });
    expect(process.getActiveResourcesInfo()).not.toContain("FSEventWrap");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
