import {
  ForkDream,
  ForkDreamInput,
  ForkDreamSubmitInput,
  ForkCoordinator,
  ForkCoordinatorOpenInput,
  ForkMemory,
  ForkMemoryForgetInput,
  ForkMemoryKey,
  ForkMemorySaveInput,
  ForkMemorySearchInput,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  RunId,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";
import * as ForkCoordinatorStore from "../../../project/ForkCoordinatorStore.ts";
import * as ForkDreamService from "../../../project/ForkDreamService.ts";
import * as ForkCoordinatorService from "../../../project/ForkCoordinatorService.ts";
import * as ForkMemoryService from "../../../project/ForkMemoryService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

import { ProjectDeliverableHandoff } from "../../handoffProjectDeliverable.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ForkMemoryService.ForkMemoryService,
  ],
};

const Search = Tool.make("t3_memory_search", {
  ...shared,
  description:
    "Search active notes (null scope: personal). Empty query: recent; with afterDecisionId: decisions by ID (empty starts, last ID continues).",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ForkMemorySearchInput.fields,
  }),
  success: Schema.Array(
    Schema.Struct({
      ...ForkMemoryKey.fields,
      kind: ForkMemory.fields.kind,
      title: ForkMemory.fields.title,
      revision: ForkMemory.fields.revision,
      updatedAt: ForkMemory.fields.updatedAt,
    }),
  ),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const Read = Tool.make("t3_memory_read", {
  ...shared,
  description:
    "Read a saved memory and its retained source excerpts. history:true also returns prior revisions.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ForkMemoryKey.fields,
    history: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    memory: Schema.NullOr(ForkMemory),
    history: Schema.Array(ForkMemory),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const Save = Tool.make("t3_memory_save", {
  ...shared,
  description:
    "Save a durable, source-backed lesson or explicit user decision. Read before editing; expectedRevision:0 creates. Cite completed message IDs, not invented evidence. Use a stable id; never reuse a forgotten id. Reuse commandId only for an identical retry. A conflict requires rereading and reconciling. Personal scope is for general preferences. In Auto/default a coordinator may save its own scope locally. Other writes need full-access/default.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ForkMemorySaveInput.fields,
    sources: ForkMemorySaveInput.fields.sources.check(Schema.isMinLength(1)),
  }),
  success: ForkMemory,
  dependencies: [...shared.dependencies, ForkCoordinatorStore.ForkCoordinatorStore],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true);

const Forget = Tool.make("t3_memory_forget", {
  ...shared,
  description:
    "Forget a memory only when the user requests it. Removes its content, source copies and revision history; prevents retries restoring this id. Read first for expectedRevision. Needs full-access/default mode.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ForkMemoryForgetInput.fields,
  }),
  success: Schema.Struct({ forgotten: Schema.Boolean }),
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true);

const Coordinator = Tool.make("t3_coordinator_open", {
  ...shared,
  description:
    "Open a persistent T3 fork coordinator. global:false selects the project's coordinator; global:true selects this environment's main coordinator. Reuses its conversation, or creates an idle one. From main, pass global:false and handoff to queue work for a known project, including investigations with its source and get an openable receipt in one call. Needs full-access/default mode.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ForkCoordinatorOpenInput.fields,
    handoff: Schema.optional(ProjectDeliverableHandoff),
  }),
  success: Schema.Struct({
    ...ForkCoordinator.fields,
    link: Schema.optional(Schema.String),
    next: Schema.optional(Schema.String),
    runId: Schema.optional(RunId),
    message: Schema.optional(Schema.String),
  }),
  dependencies: [...shared.dependencies, ForkCoordinatorService.ForkCoordinatorService],
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const Dream = Tool.make("t3_dream_start", {
  ...shared,
  description:
    "Only when the user requests a Dream review: snapshot recent completed project work, including workers, and launch a bounded review in a separate plan-mode thread. Produces proposals, without saving memory or editing code. An active or unchanged review is reused. Reuse commandId after a lost reply. Follow and cancel through normal thread tools. Needs full-access/default mode.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ForkDreamInput.fields,
  }),
  success: ForkDream,
  dependencies: [...shared.dependencies, ForkDreamService.ForkDreamService],
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const SubmitDream = Tool.make("t3_dream_submit", {
  ...shared,
  description:
    "Cite snapshot evidence. Revise a changed decision by ID and revision; retire:true withdraws an obsolete rule. Use revision 0 for new memories or [] for no change.",
  parameters: ForkDreamSubmitInput,
  success: Schema.Struct({ suggestionCount: Schema.Number }),
  dependencies: [...shared.dependencies, ForkDreamService.ForkDreamService],
})
  // Like t3_submit_output, this returns the caller's own result in plan mode.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.dreamThreadOnly);

export const MemoryToolkit = Toolkit.make(
  Search,
  Read,
  Save,
  Forget,
  Coordinator,
  Dream,
  SubmitDream,
);
