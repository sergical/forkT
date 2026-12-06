import type {
  ForkDreamEdit,
  ForkDreamResult,
  ForkDreamReview,
  ForkDreamSuggestion,
  ForkMemoryChange,
} from "@t3tools/contracts";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

export const dreamMemoryKinds = {
  preference: msg("Preference"),
  decision: msg("Decision"),
  lesson: msg("Lesson"),
  fact: msg("Fact"),
};

export const dreamDecisions = {
  saved: msg("Saved"),
  kept: msg("Kept as is"),
  stale: msg("This memory changed after the review. This suggestion can no longer be saved."),
} satisfies Record<Exclude<ForkDreamSuggestion["status"], "pending">, string>;

export const dreamChangeActions = {
  add: msg("Added"),
  update: msg("Updated"),
  archive: msg("Archived"),
} satisfies Record<ForkMemoryChange["action"], string>;

export const dreamEditStatuses = {
  branched: msg("Opened as a branch"),
  kept: msg("Kept as is"),
} satisfies Record<Exclude<ForkDreamEdit["status"], "pending">, string>;

export function dreamChangesLabel(count: number, m: M) {
  return m(
    msg`Dream changed ${plural({ count }, { one: part`${{ count }} note`, other: part`${{ count }} notes` })}`,
  );
}

export function dreamResultLabel(result: ForkDreamResult, m: M) {
  if (result.state === "legacy") return m(msg("Read earlier Dream review"));
  if (result.state === "incomplete") return m(msg("Dream review incomplete"));
  const review =
    result.suggestionCount === 0
      ? null
      : m(
          msg`Review ${plural({ count: result.suggestionCount }, { one: part`${{ count: result.suggestionCount }} suggestion`, other: part`${{ count: result.suggestionCount }} suggestions` })}`,
        );
  const changed = result.changeCount === 0 ? null : dreamChangesLabel(result.changeCount, m);
  return review && changed
    ? `${changed} · ${review}`
    : (review ?? changed ?? m(msg("Reviewed. No changes recommended.")));
}

export function dreamReviewNote(review: ForkDreamReview, m: M) {
  switch (review.state) {
    case "running":
      return m(msg("Dream is reviewing this project."));
    case "legacy":
      return m(
        msg(
          "This earlier Dream wrote its review in the conversation. It has no recorded decisions.",
        ),
      );
    case "incomplete":
      return m(msg("Dream ended without a complete review. See the conversation for details."));
    case "ready":
      return review.suggestions.length === 0 &&
        review.edits.length === 0 &&
        review.changes.length === 0
        ? m(msg("Reviewed. No changes recommended."))
        : null;
  }
}
