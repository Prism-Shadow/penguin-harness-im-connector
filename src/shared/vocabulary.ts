/**
 * Shared HTTP & domain vocabulary barrel for the World Management API
 * (`/api/world/...`) and persistent local message history.
 *
 * Re-exports split domain modules with zero circular dependencies:
 * core -> governance -> runtime.
 */

export * from "./vocabulary-core.js";
export * from "./vocabulary-governance.js";
export * from "./vocabulary-extensions.js";
export * from "./vocabulary-runtime.js";
