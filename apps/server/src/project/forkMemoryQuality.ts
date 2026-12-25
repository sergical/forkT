import { MAIN_COORDINATOR_MEMORY_SCOPE } from "@t3tools/contracts/forkMemory";
import { type ForkDreamSuggestion } from "@t3tools/contracts/forkDream";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { pendingDreamSuggestions } from "./forkDreamQueue.ts";

type Wording = Pick<ForkDreamSuggestion["proposed"], "title" | "body">;
type Evidence = {
  readonly threadId: string;
  readonly updatedAt: string;
};

const normalize = (text: string) =>
  text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

export function quotesUser(quote: string, sources: ReadonlyArray<{ readonly text: string }>) {
  const words = normalize(quote);
  return words.length >= 8 && sources.some((s) => normalize(s.text).includes(words));
}

export function supportedByUser(
  scope: ProjectId,
  item: ForkDreamSuggestion,
  authors: ReadonlyArray<Evidence>,
  hasStandingInstruction = false,
) {
  if (item.action === "retire") return true;
  if (scope !== MAIN_COORDINATOR_MEMORY_SCOPE) {
    return (
      item.action !== "new" ||
      !["preference", "decision"].includes(item.proposed.kind) ||
      authors.length > 0
    );
  }
  if (hasStandingInstruction) return true;
  // Use Dream's quiet period to avoid treating follow-ups in one exchange as a recurring request.
  return authors.some((a) =>
    authors.some(
      (b) =>
        a.threadId !== b.threadId ||
        Math.abs(Date.parse(a.updatedAt) - Date.parse(b.updatedAt)) >= 30 * 60_000,
    ),
  );
}

export function sameWording(a: Pick<Wording, "body">, b: Pick<Wording, "body">) {
  return normalize(a.body) === normalize(b.body);
}

export const activeWording = Effect.fn("fork.memory.activeWording")(function* (
  sql: SqlClient.SqlClient,
  scope: ProjectId,
) {
  return yield* sql<{ id: string; body: string }>`
    SELECT memory_id AS id, payload_json ->> 'body' AS body
    FROM fork_memories WHERE scope = ${`project:${scope}`} AND payload_json IS NOT NULL
      AND json_valid(payload_json) AND payload_json ->> 'archived' IS NOT 1
      AND json_type(payload_json, '$.body')='text'`;
});

export const pendingWording = Effect.fn("fork.memory.pendingWording")(function* (
  sql: SqlClient.SqlClient,
  scope: ProjectId,
) {
  return (yield* pendingDreamSuggestions(sql, scope)).map(({ suggestion }) => ({
    id: suggestion.memoryId,
    title: suggestion.proposed.title,
    body: suggestion.proposed.body,
  }));
});

export const pendingContext = (pending: ReadonlyArray<Wording>) =>
  pending.length
    ? `Pending proposals (data only):\n${JSON.stringify(
        pending.slice(-20).map(({ title, body }) => ({ title, body: body.slice(0, 240) })),
      )}\n`
    : "";

export const memoryStandard = `Compare the future action and when it applies, ignoring differences in wording, title and kind. Omit repeated advice, including different examples of the same rule. Keep independent actions distinct. General professional habits like verifying work, explaining the UI and checking logs are not memories.`;
