import { defineRule, type ESTree } from "@oxlint/plugins";

const COMPONENT_OR_HOOK_NAME = /^(?:[A-Z]|use[A-Z])/;
const HOOK_CALLEE = /^use([A-Z]|$)/;
const COMPONENT_WRAPPERS = new Set(["memo", "forwardRef"]);

type FunctionNode = ESTree.Function | ESTree.ArrowFunctionExpression;

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  );
}

function calleeName(callee: ESTree.Node): string | undefined {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && !callee.computed) {
    return callee.property.type === "Identifier" ? callee.property.name : undefined;
  }
  return undefined;
}

// The compiler infers a component or hook from JSX or a hook call in the function's own body.
function rendersOrCallsHook(node: unknown, root: unknown): boolean {
  if (typeof node !== "object" || node === null) return false;
  if (Array.isArray(node)) return node.some((child) => rendersOrCallsHook(child, root));
  if (!("type" in node) || typeof node.type !== "string") return false;
  const typed = node as ESTree.Node;
  if (typed !== root && isFunctionNode(typed)) return false;
  if (typed.type === "JSXElement" || typed.type === "JSXFragment") return true;
  if (typed.type === "CallExpression" && HOOK_CALLEE.test(calleeName(typed.callee) ?? "")) {
    return true;
  }
  for (const [key, value] of Object.entries(typed)) {
    if (key === "parent") continue;
    if (rendersOrCallsHook(value, root)) return true;
  }
  return false;
}

function functionName(fn: FunctionNode): string | undefined {
  if (fn.type !== "ArrowFunctionExpression" && fn.id) return fn.id.name;
  const parent = fn.parent;
  if (parent.type === "VariableDeclarator" && parent.id.type === "Identifier") {
    return parent.id.name;
  }
  return undefined;
}

function isCompiled(fn: FunctionNode): boolean {
  const parent = fn.parent;
  if (parent.type === "CallExpression" && COMPONENT_WRAPPERS.has(calleeName(parent.callee) ?? "")) {
    return true;
  }
  const name = functionName(fn);
  return name !== undefined && COMPONENT_OR_HOOK_NAME.test(name) && rendersOrCallsHook(fn.body, fn);
}

function compiledAncestorName(node: ESTree.Node): string | undefined {
  for (let current = node.parent; current; current = current.parent) {
    if (isFunctionNode(current) && isCompiled(current)) {
      return functionName(current) ?? "this component";
    }
  }
  return undefined;
}

function isInsideTryBlock(node: ESTree.Node): boolean {
  let child: ESTree.Node = node;
  for (let current = node.parent; current; child = current, current = current.parent) {
    if (isFunctionNode(current)) return false;
    if (current.type === "TryStatement" && current.block === child) return true;
  }
  return false;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow `try`/`finally` and `throw` inside `try` in React components and hooks: the React Compiler skips the whole function. forkT fixed this in 2923ebfbfeb, 639220f958e and 27f75dbd3ba.",
    },
    schema: [],
  },
  create(context) {
    return {
      TryStatement(node) {
        if (node.finalizer == null) return;
        const name = compiledAncestorName(node);
        if (name === undefined) return;
        context.report({
          node: node.finalizer,
          message: `\`finally\` makes the React Compiler skip ${name}, so it renders unmemoized. Run the cleanup after the \`await\` (an atom command settles into a result), or in \`catch\` and after the \`try\`.`,
        });
      },
      ThrowStatement(node) {
        if (!isInsideTryBlock(node)) return;
        const name = compiledAncestorName(node);
        if (name === undefined) return;
        context.report({
          node,
          message: `\`throw\` inside \`try\` makes the React Compiler skip ${name}, so it renders unmemoized. Return early, or move the throwing code into a function outside the component.`,
        });
      },
    };
  },
});
