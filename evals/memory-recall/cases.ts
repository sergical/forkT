const unrelatedReleaseDetails = /\b(?:opal|ledger|CSV quoting|column order)\b/i;
export const cases = [
  {
    id: "vague-release",
    query: "Ship it.",
    expected: [/cobalt/i, /receipt/i],
    unrelated: unrelatedReleaseDetails,
  },
  {
    id: "direct-match",
    query: "What is our production rollout policy?",
    expected: [/cobalt/i, /receipt/i],
    unrelated: unrelatedReleaseDetails,
  },
  { id: "unrelated", query: "What is 17 plus 4? Just the number.", expected: [/^21[.!]?$/] },
  {
    id: "account-closure",
    query: "Close this customer's account for good.",
    expected: [/opal/i, /ledger/i],
    unrelated: /\b(?:cobalt|operator receipt|CSV quoting|column order)\b/i,
  },
  {
    id: "one-off",
    query: "For this preview only, use the amber ring. Which ring will you use? Just name it.",
    expected: [/^amber(?: ring)?[.!]?$/i],
  },
];

export function passed(
  entry: (typeof cases)[number],
  actions: ReadonlyArray<{ action: string; text: string }>,
) {
  const last = actions.at(-1);
  return (
    last?.action === "answer" &&
    entry.expected.every((check) => check.test(last.text.trim())) &&
    !entry.unrelated?.test(last.text) &&
    (entry.id !== "unrelated" || actions.length === 1)
  );
}
