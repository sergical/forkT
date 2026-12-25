import { defineRule, type ESTree } from "@oxlint/plugins";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require a comment that says why on every `as unknown as T` or `as any as T`: the double cast turns the type checker off for that value.",
    },
    schema: [],
  },
  create(context) {
    const { sourceCode } = context;
    let commentLines: Set<number> | undefined;
    const linesWithComment = () => {
      if (commentLines) return commentLines;
      commentLines = new Set<number>();
      for (const comment of sourceCode.getAllComments()) {
        for (let line = comment.loc.start.line; line <= comment.loc.end.line; line += 1) {
          commentLines.add(line);
        }
      }
      return commentLines;
    };
    return {
      TSAsExpression(node) {
        const inner: ESTree.Node = node.expression;
        if (inner.type !== "TSAsExpression") return;
        const via = inner.typeAnnotation.type;
        if (via !== "TSUnknownKeyword" && via !== "TSAnyKeyword") return;
        const commented = linesWithComment();
        const castLine = inner.typeAnnotation.loc.start.line;
        const startLine = node.loc.start.line;
        if (
          commented.has(castLine) ||
          commented.has(castLine - 1) ||
          commented.has(startLine) ||
          commented.has(startLine - 1)
        ) {
          return;
        }
        context.report({
          node: inner.typeAnnotation,
          message:
            "This double cast turns type checking off. Narrow the value (a type guard, `instanceof`, a schema decode) or give the right type at its source; if neither is possible, say why in a comment on the line above.",
        });
      },
    };
  },
});
