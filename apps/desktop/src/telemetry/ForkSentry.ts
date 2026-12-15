import * as Sentry from "@sentry/electron/main";
import { FORK_SENTRY_DSN } from "@t3tools/shared/forkSentry";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as Electron from "electron";

/** T3 fork: main-process errors and native crashes in fork builds. Runs before the app starts. */
export const initForkSentry = Effect.gen(function* () {
  const enabled = yield* DesktopManagedPolicy.allowForkSentry;
  const ipc = yield* DesktopIpc.DesktopIpc;
  yield* ipc.handleSync(
    DesktopIpc.makeSyncIpcMethod({
      channel: IpcChannels.GET_FORK_SENTRY_ENABLED_CHANNEL,
      result: Schema.Boolean,
      handler: () => Effect.succeed(enabled),
    }),
  );
  if (!enabled) return;
  Sentry.init({
    // The default protocol transport must register before Electron is ready. The renderer
    // uses its own browser SDK, so no Sentry preload or extra scheme is needed.
    ipcMode: Sentry.IPCMode.Classic,
    getSessions: () => [],
    dataCollection: { userInfo: false },
    dsn: FORK_SENTRY_DSN.desktop,
    release: `t3-fork@${Electron.app.getVersion()}`,
    environment: "production",
  });
});
