// forkT's own rules. Upstream's index.ts takes one import and one spread from this file, so adding
// a fork rule never touches it again. fork-lint-overrides.ts says where each rule applies.
import noReactCompilerTryBailout from "./rules/no-react-compiler-try-bailout.ts";
import noUnexplainedDoubleCast from "./rules/no-unexplained-double-cast.ts";

export const forkRules = {
  "no-react-compiler-try-bailout": noReactCompilerTryBailout,
  "no-unexplained-double-cast": noUnexplainedDoubleCast,
};
