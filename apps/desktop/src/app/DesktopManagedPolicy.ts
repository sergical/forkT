/**
 * DesktopManagedPolicy - the administrator's managed policy as the desktop app reads it, at most
 * once: every desktop check needs the same answer.
 *
 * @module DesktopManagedPolicy
 */
import * as NodeModule from "node:module";

import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import {
  layerWindowsRegistry,
  ManagedPolicyFileError,
  readManagedPolicy,
} from "@t3tools/shared/managedPolicyFile";
import { FORK_SENTRY_ENV, forkSentryEnabled } from "@t3tools/shared/forkSentry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isDoNotTrackSet } from "@t3tools/shared/otelEnvironment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Electron from "electron";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";

type FoundPolicy = Effect.Success<ReturnType<typeof readManagedPolicy>>;
const isManagedPolicyFileError = Schema.is(ManagedPolicyFileError);

export class DesktopManagedPolicy extends Context.Service<
  DesktopManagedPolicy,
  {
    /** The policy on this machine, undefined without one; fails when it cannot be used. */
    readonly read: Effect.Effect<FoundPolicy, ManagedPolicyFileError>;
  }
>()("@t3tools/desktop/app/DesktopManagedPolicy") {}

export const allowForkSentry = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const { isPackaged } = yield* DesktopEnvironment.DesktopEnvironment;
  if (isDoNotTrackSet(env) || !forkSentryEnabled(env[FORK_SENTRY_ENV], isPackaged)) return false;
  return yield* (yield* DesktopManagedPolicy).read.pipe(
    Effect.map((policy) => policy?.document.limits?.telemetry !== false),
    Effect.orElseSucceed(() => false),
  );
});

// Chromium trusts the certificates the OS does, which a corporate proxy may rely on; Node does not.
// It works only once Electron is ready, and layers read the policy before that.
const layerSystemHttpClient = FetchHttpClient.layer.pipe(
  Layer.provide(
    Layer.succeed(FetchHttpClient.Fetch, async (url, init) => {
      await Electron.app.whenReady();
      return Electron.net.fetch(String(url), { ...init, cache: "no-store", credentials: "omit" });
    }),
  ),
);

const requireForFfi = NodeModule.createRequire(import.meta.url);

export const layer = Layer.effect(
  DesktopManagedPolicy,
  Effect.gen(function* () {
    const { platform } = yield* DesktopEnvironment.DesktopEnvironment;
    const read = yield* Effect.cached(
      readManagedPolicy(platform).pipe(
        Effect.provideContext(
          yield* Effect.context<Effect.Services<ReturnType<typeof readManagedPolicy>>>(),
        ),
      ),
    );
    return DesktopManagedPolicy.of({ read });
  }),
).pipe(
  Layer.provide([
    layerWindowsRegistry(async () => requireForFfi("ffi-rs") as typeof import("ffi-rs")),
    layerSystemHttpClient,
  ]),
);

/** A machine with `policy` deployed, one whose policy cannot be used, or none. */
export const layerTest = (policy?: ManagedPolicyDocument | ManagedPolicyFileError) =>
  Layer.succeed(
    DesktopManagedPolicy,
    DesktopManagedPolicy.of({
      read:
        policy === undefined
          ? Effect.undefined
          : isManagedPolicyFileError(policy)
            ? Effect.fail(policy)
            : Effect.succeed({ source: "/test/policy.json", document: policy }),
    }),
  );
