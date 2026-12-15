import * as Schema from "effect/Schema";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  ForkMemory,
  ForkMemoryChange,
  ForkMemoryCitationRef,
  ForkMemorySaveInput,
  ForkMemorySource,
} from "./forkMemory.ts";

export const ForkDreamWording = Schema.Struct({
  kind: ForkMemory.fields.kind,
  title: ForkMemory.fields.title,
  body: ForkMemory.fields.body,
});

const proposalFields = {
  memoryId: ForkMemory.fields.id,
  expectedRevision: NonNegativeInt,
  reason: ForkMemory.fields.reason,
};

/** Agent instruction files Dream may propose edits to. */
export const ForkDreamEditPath = TrimmedNonEmptyString.check(
  Schema.isMaxLength(300),
  Schema.isPattern(
    /^(?:(?:(?!\.{1,2}\/)[\w.-]+\/)*(?:AGENTS|CLAUDE)\.md|\.(?:agents|claude)\/skills\/(?!\.{1,2}\/)[\w.-]+\/SKILL\.md)$/u,
  ),
);

/** Low-risk memory upkeep Dream applies directly, each undoable. */
export const ForkDreamHousekeeping = Schema.Struct({
  action: Schema.Literals(["merge", "date", "archive"]),
  memoryId: ForkMemory.fields.id,
  expectedRevision: ForkMemory.fields.revision,
  /** merge: the duplicates archived into memoryId. */
  mergeIds: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        memoryId: ForkMemory.fields.id,
        expectedRevision: ForkMemory.fields.revision,
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  ),
  /** merge and date: the full revised wording of memoryId. */
  title: Schema.optionalKey(ForkMemory.fields.title),
  body: Schema.optionalKey(ForkMemory.fields.body),
  /** archive: the code that contradicts the note. */
  citations: Schema.optionalKey(
    Schema.Array(ForkMemoryCitationRef).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  ),
  reason: ForkMemory.fields.reason,
});
export type ForkDreamHousekeeping = typeof ForkDreamHousekeeping.Type;

export const ForkDreamEditProposal = Schema.Struct({
  path: ForkDreamEditPath,
  /** Exact existing text to replace; empty appends to the file (or creates it). */
  find: Schema.String.check(Schema.isMaxLength(4000)),
  replace: TrimmedNonEmptyString.check(Schema.isMaxLength(4000)),
  reason: ForkMemory.fields.reason,
  sources: ForkMemorySaveInput.fields.sources.check(Schema.isMinLength(1)),
});

export const ForkDreamSubmitInput = Schema.Struct({
  /** Snapshot IDs the Dream inspected, including notes it chose to leave unchanged. */
  reviewedIds: Schema.optionalKey(Schema.Array(ForkMemory.fields.id).check(Schema.isMaxLength(28))),
  housekeeping: Schema.optionalKey(
    Schema.Array(ForkDreamHousekeeping).check(Schema.isMaxLength(8)),
  ),
  edits: Schema.optionalKey(Schema.Array(ForkDreamEditProposal).check(Schema.isMaxLength(3))),
  suggestions: Schema.Array(
    Schema.Struct({
      ...proposalFields,
      retire: Schema.optionalKey(Schema.Boolean),
      standingInstruction: Schema.optionalKey(Schema.String),
      kind: Schema.optionalKey(ForkDreamWording.fields.kind),
      title: Schema.optionalKey(ForkDreamWording.fields.title),
      body: Schema.optionalKey(ForkDreamWording.fields.body),
      sources: ForkMemorySaveInput.fields.sources.check(Schema.isMinLength(1)),
    }),
  ).check(Schema.isMaxLength(5)),
});
export type ForkDreamSubmitInput = typeof ForkDreamSubmitInput.Type;

export const ForkDreamSuggestion = Schema.Struct({
  ...proposalFields,
  suggestionId: ForkMemory.fields.id,
  action: Schema.Literals(["new", "update", "retire"]),
  original: Schema.NullOr(ForkDreamWording),
  proposed: ForkDreamWording,
  sources: Schema.Array(ForkMemorySource),
  status: Schema.Literals(["pending", "saved", "kept", "stale"]),
});
export type ForkDreamSuggestion = typeof ForkDreamSuggestion.Type;

export const ForkDreamEdit = Schema.Struct({
  editId: TrimmedNonEmptyString,
  path: ForkDreamEditPath,
  find: Schema.String,
  replace: Schema.String,
  reason: ForkMemory.fields.reason,
  sources: Schema.Array(ForkMemorySource),
  /** branched: a worktree thread is making the edit on its own branch. */
  status: Schema.Literals(["pending", "branched", "kept"]),
  branchThreadId: Schema.optionalKey(ThreadId),
});
export type ForkDreamEdit = typeof ForkDreamEdit.Type;

export const ForkDreamThreadInput = Schema.Struct({ threadId: ThreadId });
export const ForkDreamDecideInput = Schema.Struct({
  threadId: ThreadId,
  /** A suggestionId, or an editId for a proposed file edit. */
  suggestionId: ForkDreamSuggestion.fields.suggestionId,
  /** save and keep decide a memory suggestion; branch and keep decide a file edit. */
  decision: Schema.Literals(["save", "keep", "branch", "undo"]),
});
export type ForkDreamDecideInput = typeof ForkDreamDecideInput.Type;

const reviewInfo = {
  main: Schema.optionalKey(Schema.Literal(true)),
  instanceId: Schema.optionalKey(ProviderInstanceId),
  model: Schema.optionalKey(Schema.String),
  reviewedCount: Schema.optionalKey(NonNegativeInt),
  failure: Schema.optionalKey(
    Schema.Literals([
      "allowance",
      "permission",
      "invalid",
      "provider",
      "missing",
      "sign-in",
      "model",
    ]),
  ),
};
export const ForkDreamReview = Schema.Struct({
  ...reviewInfo,
  threadId: ThreadId,
  projectId: ProjectId,
  state: Schema.Literals(["running", "ready", "incomplete", "legacy"]),
  cancelled: Schema.optionalKey(Schema.Literal(true)),
  sourceCount: NonNegativeInt,
  suggestions: Schema.Array(ForkDreamSuggestion),
  /** Housekeeping Dream already applied; undo with forkMemory.undo and batchId `dream:<threadId>`. */
  changes: Schema.Array(ForkMemoryChange),
  edits: Schema.Array(ForkDreamEdit),
});
export type ForkDreamReview = typeof ForkDreamReview.Type;

export const ForkDreamResultsInput = Schema.Struct({ threadId: Schema.optionalKey(ThreadId) });
export const ForkDreamResult = Schema.Struct({
  ...reviewInfo,
  pendingCount: Schema.optionalKey(NonNegativeInt),
  threadId: ThreadId,
  projectId: ProjectId,
  state: Schema.Literals(["running", "ready", "incomplete", "legacy"]),
  cancelled: Schema.optionalKey(Schema.Literal(true)),
  suggestionCount: NonNegativeInt,
  changeCount: NonNegativeInt,
  completedAt: IsoDateTime,
});
export type ForkDreamResult = typeof ForkDreamResult.Type;
