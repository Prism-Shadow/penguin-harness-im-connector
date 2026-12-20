/**
 * Control & Governance Write World Agent Tools — thin composer combining:
 * - `./tool-defs-governance.ts`: `world_request_action`, `world_manage_binding`
 * - `./tool-defs-onboard.ts`: `world_onboard`, `world_claim_owner`
 * - `./tool-defs-automation.ts`: `world_handover_scope`, `world_filter`
 *
 * Strict DAG rule: MUST NOT import `./index.js`, `./tool-defs-write.js`,
 * `./tool-defs-read.js`, or `./tool-defs-messaging.js`.
 */
import type { BuiltinTool, HostToolContext } from "@prismshadow/penguin-core";
import type { WorldAgentToolsDeps } from "./tool-guard.js";
import { buildFilterTool, buildHandoverScopeTool } from "./tool-defs-automation.js";
import { buildManageBindingTool, buildRequestActionTool } from "./tool-defs-governance.js";
import { buildClaimOwnerTool, buildOnboardTool } from "./tool-defs-onboard.js";

export interface ControlWorldAgentTools {
  requestActionTool: BuiltinTool;
  manageBindingTool: BuiltinTool;
  onboardTool: BuiltinTool;
  claimOwnerTool: BuiltinTool;
  handoverScopeTool: BuiltinTool;
  filterTool: BuiltinTool;
}

/** Composes all 6 control, governance, and automation World Agent tools. */
export function createControlWorldAgentTools(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): ControlWorldAgentTools {
  return {
    requestActionTool: buildRequestActionTool(deps, ctx),
    manageBindingTool: buildManageBindingTool(deps, ctx),
    onboardTool: buildOnboardTool(deps, ctx),
    claimOwnerTool: buildClaimOwnerTool(deps, ctx),
    handoverScopeTool: buildHandoverScopeTool(deps, ctx),
    filterTool: buildFilterTool(deps, ctx),
  };
}
