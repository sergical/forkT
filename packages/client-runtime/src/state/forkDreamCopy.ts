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
  kept: msg("Unchanged"),
  pending: msg("Proposed"),
  stale: msg("Out of date"),
} satisfies Record<ForkDreamSuggestion["status"], string>;

export const dreamChangeActions = {
  add: msg("Added"),
  update: msg("Updated"),
  archive: msg("Archived"),
} satisfies Record<ForkMemoryChange["action"], string>;

export const dreamEditStatuses = {
  pending: msg("Proposed"),
  branched: msg("Branch opened"),
  kept: msg("Unchanged"),
} satisfies Record<ForkDreamEdit["status"], string>;

export function dreamChangesLabel(count: number, m: M) {
  return m(
    msg`Dream changed ${plural({ count }, { one: part`${{ count }} note`, other: part`${{ count }} notes` })}`,
  );
}

export function dreamSuggestionsLabel(count: number, m: M) {
  return m(
    msg`${plural({ count }, { one: part`${{ count }} suggestion`, other: part`${{ count }} suggestions` })}`,
  );
}

export function dreamResultLabel(result: ForkDreamResult, m: M) {
  if (result.state === "legacy") return m(msg("Read earlier Dream review"));
  if (result.cancelled) return m(msg("Dream review stopped"));
  if (result.state === "incomplete") return m(msg("Dream review failed"));
  const review =
    result.suggestionCount === 0 ? null : dreamSuggestionsLabel(result.suggestionCount, m);
  const changed = result.changeCount === 0 ? null : dreamChangesLabel(result.changeCount, m);
  return review && changed
    ? `${changed} · ${review}`
    : (review ?? changed ?? m(msg("No changes suggested.")));
}

export function dreamReviewNote(review: ForkDreamReview, m: M) {
  switch (review.state) {
    case "running":
      return m(msg("Dream is reviewing retained evidence."));
    case "legacy":
      return m(
        msg(
          "This earlier Dream wrote its review in the conversation. It has no recorded decisions.",
        ),
      );
    case "incomplete":
      return review.cancelled
        ? m(msg("Dream review stopped. See the conversation for details."))
        : m(msg("Dream review failed. See the conversation for details."));
    case "ready":
      return review.suggestions.length === 0 &&
        review.edits.length === 0 &&
        review.changes.length === 0
        ? m(msg("No changes suggested."))
        : null;
  }
}
