/**
 * Compatibility & side-effect-free explain facade barrel.
 *
 * Keeps acyclic dependency order (`compatibility-core` -> `explain` -> `compatibility`).
 */

export {
  type BindingCompatibilityInput,
  inferResourceKind,
  checkBindingCompatibility,
} from "./compatibility-core.js";

export {
  type ExplainEvaluationContext,
  evaluateExplain,
} from "./explain.js";
