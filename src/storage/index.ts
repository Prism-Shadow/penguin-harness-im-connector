/**
 * Standalone SQLite storage layer for the IM connector: schema & migration,
 * state stores (`WorldStateRepo`), local message history, and 0o600 auth vault.
 */

export * from "./world-db.js";
export * from "./accounts-bindings-store.js";
export * from "./governance-store.js";
export * from "./automation-store.js";
export * from "./revisions-watermarks-store.js";
export * from "./extensions-store.js";
export * from "./extensions-governance-store.js";
export * from "./world-state-repo.js";
export * from "./history-repo.js";
export * from "./auth-vault.js";
