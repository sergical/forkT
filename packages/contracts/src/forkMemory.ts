import * as Schema from "effect/Schema";

import {
  CommandId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** Reserved memory scope for the main coordinator, independent of its workspace. */
export const MAIN_COORDINATOR_MEMORY_SCOPE = ProjectId.make("fork:main-memory");

const MemoryId = TrimmedNonEmptyString.check(Schema.isMaxLength(100));
const MemoryTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(160));
const MemoryBody = TrimmedNonEmptyString.check(Schema.isMaxLength(8000));
const MemoryReason = TrimmedNonEmptyString.check(Schema.isMaxLength(1000));

export const ForkMemorySourceRef = Schema.Struct({ threadId: ThreadId, messageId: MessageId });
export const ForkMemorySource = Schema.Struct({
  ...ForkMemorySourceRef.fields,
  text: Schema.String,
});

/** A cited span of code, `path:startLine-endLine@commit`, relative to the project checkout. */
export const ForkMemoryCitationRef = Schema.Struct({
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  startLine: PositiveInt,
  endLine: PositiveInt,
  /** A commit id; the excerpt is read at this commit instead of from the checkout. */
  commit: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,64}$/iu))),
});
export type ForkMemoryCitationRef = typeof ForkMemoryCitationRef.Type;
export const ForkMemoryCitation = Schema.Struct({
  ...ForkMemoryCitationRef.fields,
  text: Schema.String,
});
export type ForkMemoryCitation = typeof ForkMemoryCitation.Type;

/** Who wrote a revision without a person or agent asking: run-end capture, Dream, or expiry. */
export const ForkMemoryOrigin = Schema.Literals(["capture", "dream", "expiry"]);
export type ForkMemoryOrigin = typeof ForkMemoryOrigin.Type;

export const ForkMemoryKey = Schema.Struct({
  projectId: Schema.NullOr(ProjectId),
  id: MemoryId,
});
export type ForkMemoryKey = typeof ForkMemoryKey.Type;

export const ForkMemory = Schema.Struct({
  archived: Schema.optionalKey(Schema.Boolean),
  ...ForkMemoryKey.fields,
  kind: Schema.Literals(["preference", "decision", "lesson", "fact"]),
  title: MemoryTitle,
  body: MemoryBody,
  revision: PositiveInt,
  sources: Schema.Array(ForkMemorySource),
  citations: Schema.optionalKey(Schema.Array(ForkMemoryCitation)),
  origin: Schema.optionalKey(ForkMemoryOrigin),
  /** Set on reads when a cited code span no longer matches the checkout. */
  flagged: Schema.optionalKey(Schema.Boolean),
  reason: MemoryReason,
  updatedAt: IsoDateTime,
});
export type ForkMemory = typeof ForkMemory.Type;

export const ForkMemorySummary = Schema.Struct({
  ...ForkMemoryKey.fields,
  kind: ForkMemory.fields.kind,
  title: MemoryTitle,
  excerpt: Schema.String,
  revision: PositiveInt,
  updatedAt: IsoDateTime,
});
export type ForkMemorySummary = typeof ForkMemorySummary.Type;

const ProjectDecisionRef = Schema.Struct({
  projectId: ProjectId,
  id: MemoryId,
  revision: PositiveInt,
});

export const ForkMemorySaveInput = Schema.Struct({
  archived: Schema.optionalKey(Schema.Boolean),
  ...ForkMemoryKey.fields,
  commandId: CommandId,
  expectedRevision: NonNegativeInt,
  kind: ForkMemory.fields.kind,
  title: MemoryTitle,
  body: MemoryBody,
  sources: Schema.Array(ForkMemorySourceRef).check(Schema.isMaxLength(10)),
  citations: Schema.optionalKey(Schema.Array(ForkMemoryCitationRef).check(Schema.isMaxLength(5))),
  reason: MemoryReason,
});
export type ForkMemorySaveInput = typeof ForkMemorySaveInput.Type;

export const ForkMemoryClientSaveInput = Schema.Struct({
  ...ForkMemorySaveInput.fields,
  reviewedDecision: Schema.optionalKey(ProjectDecisionRef),
});
export type ForkMemoryClientSaveInput = typeof ForkMemoryClientSaveInput.Type;

export const ForkMemoryForgetInput = Schema.Struct({
  ...ForkMemoryKey.fields,
  expectedRevision: PositiveInt,
});
export type ForkMemoryForgetInput = typeof ForkMemoryForgetInput.Type;

export const ForkMemorySearchInput = Schema.Struct({
  afterDecisionId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))),
  projectId: Schema.NullOr(ProjectId),
  query: Schema.String.check(Schema.isMaxLength(500)),
});
export type ForkMemorySearchInput = typeof ForkMemorySearchInput.Type;

/** Every scope in one environment; an empty query lists them all. */
export const ForkMemoryIndexInput = Schema.Struct({
  query: Schema.String.check(Schema.isMaxLength(500)),
});
export type ForkMemoryIndexInput = typeof ForkMemoryIndexInput.Type;

export const ForkMemoryIndexEntry = Schema.Struct({
  newerDecision: Schema.optionalKey(ProjectDecisionRef),
  archived: Schema.optionalKey(Schema.Boolean),
  origin: Schema.optionalKey(ForkMemoryOrigin),
  flagged: Schema.optionalKey(Schema.Boolean),
  ...ForkMemoryKey.fields,
  kind: ForkMemory.fields.kind,
  title: MemoryTitle,
  revision: PositiveInt,
  updatedAt: IsoDateTime,
});
export type ForkMemoryIndexEntry = typeof ForkMemoryIndexEntry.Type;

/** One automatic write, undoable while the memory still holds `toRevision`. */
export const ForkMemoryChange = Schema.Struct({
  changeId: TrimmedNonEmptyString,
  batchId: TrimmedNonEmptyString,
  origin: ForkMemoryOrigin,
  threadId: Schema.NullOr(ThreadId),
  ...ForkMemoryKey.fields,
  title: MemoryTitle,
  action: Schema.Literals(["add", "update", "archive"]),
  fromRevision: NonNegativeInt,
  toRevision: PositiveInt,
  createdAt: IsoDateTime,
  undone: Schema.Boolean,
});
export type ForkMemoryChange = typeof ForkMemoryChange.Type;

export const ForkMemoryChangesInput = Schema.Struct({
  batchId: Schema.optionalKey(TrimmedNonEmptyString),
  /** Only one note's changes. */
  memory: Schema.optionalKey(ForkMemoryKey),
});
export type ForkMemoryChangesInput = typeof ForkMemoryChangesInput.Type;

export const ForkMemoryUndoInput = Schema.Struct({
  batchId: TrimmedNonEmptyString,
  changeId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ForkMemoryUndoInput = typeof ForkMemoryUndoInput.Type;

export const ForkMemoryUndoResult = Schema.Struct({
  undone: NonNegativeInt,
  /** Changes left alone because the memory changed again after the automatic write. */
  skipped: NonNegativeInt,
});
export type ForkMemoryUndoResult = typeof ForkMemoryUndoResult.Type;

export class ForkMemoryError extends Schema.TaggedError<ForkMemoryError>()("ForkMemoryError", {
  reason: Schema.Literals([
    "storage",
    "invalid",
    "conflict",
    "not_found",
    "source_unavailable",
    "forgotten",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "storage":
        return "Could not access memory.";
      case "invalid":
        return "The memory request is invalid.";
      case "conflict":
        return "Memory changed. Read the current revision before editing it.";
      case "not_found":
        return "The project or memory was not found.";
      case "source_unavailable":
        return "A memory source is unavailable in this project.";
      case "forgotten":
        return "This memory was forgotten and cannot be restored by a retry.";
    }
  }
}
