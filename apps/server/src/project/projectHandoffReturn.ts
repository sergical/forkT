import {
  forkProjectHandoffThreadId,
  type CommandId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Context from "effect/Context";

export const PROJECT_HANDOFF_NEXT =
  "Reply with the project link and starting folder, then end your turn. forkT delivers the result or blocker to Main automatically. Do not call t3_thread_wait, check status, or request a separate report.";

export interface ProjectHandoffCheckout {
  readonly checkoutPath: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
}

// Only the authorized handoff installs this value. A client-chosen message or command ID cannot register a return.
export class ProjectHandoffRegistration extends Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly environmentId: EnvironmentId;
      readonly sourceThreadId: ThreadId;
      readonly coordinatorThreadId: ThreadId;
      readonly checkout?: ProjectHandoffCheckout;
    }
  | undefined
>("fork/ProjectHandoffRegistration", { defaultValue: () => undefined }) {}

export const ProjectHandoffWorker = Context.Reference<
  { readonly commandId: CommandId; readonly checkout: ProjectHandoffCheckout } | undefined
>("fork/ProjectHandoffWorker", { defaultValue: () => undefined });

export const projectHandoffWorkerThreadId = (commandId: CommandId) =>
  forkProjectHandoffThreadId(`worker:${hashTelemetryId(commandId)}`);
