/**
 * `@penguinharness/world` web half (`./web`) compiled by the Penguin Web App:
 * exports `{ modules: [WorldWebModule], api }` matching Penguin's web plugin contract.
 */
import * as api from "./api";
import { WorldWebModule } from "./module";

export { WorldWebModule };
export { mainPanelDefinition, WorldDockPanelBody } from "./main-dock-panel";
export {
  WorldOnboardCard,
  parseWorldOnboardResult,
  registerWorldOnboardInlineCard,
} from "./components/WorldOnboardCard";

export default { modules: [WorldWebModule], api };
