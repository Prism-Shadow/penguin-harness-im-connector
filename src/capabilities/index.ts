/**
 * Built-in platform capability manifests, setup guides, live per-scope
 * capability matrix, compatibility/explain engine, and 5-stage diagnostics.
 */

export {
  WORLD_PLATFORMS,
  PLATFORM_DISPLAY_LABELS,
  DELIVERY_STATE_LABELS,
  PLATFORM_SETUP_GUIDES,
  BUILTIN_PLATFORM_MANIFESTS,
  PENGUIN_IM_CONSUMER_MANIFEST,
  PENGUIN_TEXT_ONLY_CONSUMER_MANIFEST,
  BOARD_AUDIT_CONSUMER_MANIFEST,
  getConsumerManifest,
  getPlatformManifest,
  getSetupGuides,
  getScopePromptExamples,
} from "./manifests.js";

export {
  DIAGNOSTIC_STAGES,
  DIAGNOSTIC_STAGE_LABELS,
  type DiagnoseBotSetupOptions,
  redactDiagnosticSecrets,
  extractKnownSecrets,
  sanitizeDiagnosticResult,
  diagnoseBotSetupFallback,
} from "./diagnostics.js";

export {
  type BindingCompatibilityInput,
  type ExplainEvaluationContext,
  inferResourceKind,
  checkBindingCompatibility,
  evaluateExplain,
} from "./compatibility.js";

export {
  type BuildScopeCapabilityMatrixInput,
  buildScopeCapabilityMatrix,
  computeScopeIsolation,
} from "./capability-matrix.js";

export {
  platformSupportsInteractiveButtons,
  platformSupportsCommandMenuSync,
  platformSupportsTurnReactions,
  platformSupportsLiveEdit,
  platformSupportsMessageRecall,
  platformSupportsMessageEdit,
  getPlatformPassiveReplyWindowMs,
  getPlatformInterimReplyBudget,
} from "./capability-matrix-helpers.js";
