/**
 * Facade repository over the standalone World SQLite database.
 *
 * Delegates persistence across three cohesive domain stores while preserving
 * the exact public `WorldStateRepo` contract:
 * - `AccountsBindingsStore` (bindings, accounts, discovered scopes, speakers)
 * - `GovernanceStore` (approvals, interaction receipts, interactive questions)
 * - `AutomationStore` (cursors, hook filters, worker runs, global settings)
 */

import type { DatabaseSync } from "node:sqlite";
import { ensureWorldSchema, getWorldMeta, setWorldMeta } from "./world-db.js";
import {
  AccountsBindingsStore,
  type PatchWorldBindingInput,
  type UpsertWorldAccountInput,
  type UpsertWorldBindingInput,
  type UpsertWorldDiscoveredScopeInput,
  type UpsertWorldRecentSpeakerInput,
} from "./accounts-bindings-store.js";
import {
  GovernanceStore,
  type CreateWorldApprovalInput,
  type ResolveApprovalGuardedInput,
  type ResolveApprovalGuardedResult,
  type UpsertWorldQuestionInput,
} from "./governance-store.js";
import {
  AutomationStore,
  type PatchWorldGlobalSettingsInput,
  type UpsertWorldCursorInput,
  type UpsertWorldInboundFilterInput,
  type UpsertWorldWorkerRunInput,
  type WorldGlobalSettings,
} from "./automation-store.js";
import {
  RevisionsWatermarksStore,
  type RecordFilterRevisionInput,
  type UpsertTransportWatermarkInput,
} from "./revisions-watermarks-store.js";
import {
  ExtensionsStore,
  type PatchWorldExtensionInput,
  type RecordExtensionRevisionInput,
  type UpsertWorldExtensionInput,
  type WorldExtensionConfigRecord,
} from "./extensions-store.js";
import {
  ExtensionsGovernanceStore,
  type WorldExtensionScheduleRunRecord,
} from "./extensions-governance-store.js";
import type {
  WorldAccountRecord,
  WorldApprovalEffect,
  WorldApprovalRecord,
  WorldApprovalStatus,
  WorldBindingRecord,
  WorldCursorRecord,
  WorldDiscoveredScope,
  WorldExtensionKvEntry,
  WorldExtensionRecord,
  WorldExtensionRevisionRecord,
  WorldExtensionRevisionStatus,
  WorldExtensionRuntimeLogEntry,
  WorldExtensionRuntimeLogStats,
  WorldFilterRevisionRecord,
  WorldFilterRevisionStatus,
  WorldHookFilterDirection,
  WorldHookFilterRule,
  WorldInboundFilterRule,
  WorldPlatform,
  WorldQuestionRecord,
  WorldQuestionStatus,
  WorldRecentSpeakerRecord,
  WorldTransportWatermarkRecord,
  WorldWorkerRunRecord,
} from "../shared/vocabulary.js";

export type {
  UpsertWorldBindingInput,
  PatchWorldBindingInput,
  UpsertWorldAccountInput,
  UpsertWorldDiscoveredScopeInput,
  UpsertWorldRecentSpeakerInput,
  CreateWorldApprovalInput,
  ResolveApprovalGuardedInput,
  ResolveApprovalGuardedResult,
  UpsertWorldQuestionInput,
  UpsertWorldCursorInput,
  UpsertWorldInboundFilterInput,
  UpsertWorldWorkerRunInput,
  WorldGlobalSettings,
  PatchWorldGlobalSettingsInput,
  RecordFilterRevisionInput,
  UpsertTransportWatermarkInput,
  UpsertWorldExtensionInput,
  PatchWorldExtensionInput,
  RecordExtensionRevisionInput,
  WorldExtensionConfigRecord,
  WorldExtensionScheduleRunRecord,
};

export type WorldState = WorldStateRepo;

/**
 * Unified SQLite persistence facade for World bindings, accounts, governance,
 * cursors, hook filters, worker runs, and plugin settings.
 */
export class WorldStateRepo {
  private initialized = false;
  private readonly accountsBindings: AccountsBindingsStore;
  private readonly governance: GovernanceStore;
  private readonly automation: AutomationStore;
  private readonly revisionsWatermarks: RevisionsWatermarksStore;
  private readonly extensions: ExtensionsStore;
  private readonly extGovernance: ExtensionsGovernanceStore;

  constructor(private readonly db: DatabaseSync) {
    const ensure = () => this.ensureSchema();
    this.accountsBindings = new AccountsBindingsStore(db, ensure);
    this.governance = new GovernanceStore(db, ensure);
    this.automation = new AutomationStore(db, ensure);
    this.revisionsWatermarks = new RevisionsWatermarksStore(db, ensure);
    this.extensions = new ExtensionsStore(db, ensure);
    this.extGovernance = new ExtensionsGovernanceStore(db, ensure);
  }

  private ensureSchema(): void {
    if (this.initialized) return;
    ensureWorldSchema(this.db);
    this.initialized = true;
  }

  // ---- Bindings ----

  listBindings(): WorldBindingRecord[] {
    return this.accountsBindings.listBindings();
  }

  findBinding(name: string): WorldBindingRecord | null {
    return this.accountsBindings.findBinding(name);
  }

  upsertBinding(input: UpsertWorldBindingInput): WorldBindingRecord {
    return this.accountsBindings.upsertBinding(input);
  }

  patchBinding(name: string, patch: PatchWorldBindingInput): WorldBindingRecord | null {
    return this.accountsBindings.patchBinding(name, patch);
  }

  deleteBinding(name: string): WorldBindingRecord | null {
    return this.accountsBindings.deleteBinding(name);
  }

  // ---- Accounts ----

  listAccounts(): WorldAccountRecord[] {
    return this.accountsBindings.listAccounts();
  }

  findAccount(name: string): WorldAccountRecord | null {
    return this.accountsBindings.findAccount(name);
  }

  upsertAccount(input: UpsertWorldAccountInput): WorldAccountRecord {
    return this.accountsBindings.upsertAccount(input);
  }

  deleteAccount(name: string): boolean {
    return this.accountsBindings.deleteAccount(name);
  }

  // ---- Approvals & Interaction Idempotency ----

  listApprovals(status?: WorldApprovalStatus): WorldApprovalRecord[] {
    return this.governance.listApprovals(status);
  }

  findApproval(id: string): WorldApprovalRecord | null {
    return this.governance.findApproval(id);
  }

  createApproval(input: CreateWorldApprovalInput): WorldApprovalRecord {
    return this.governance.createApproval(input);
  }

  resolveApproval(
    id: string,
    decision: "approved" | "rejected",
    resolvedBy: string,
    note?: string,
  ): WorldApprovalRecord | null {
    return this.governance.resolveApproval(id, decision, resolvedBy, note);
  }

  resolveApprovalGuarded(
    id: string,
    input: ResolveApprovalGuardedInput,
  ): ResolveApprovalGuardedResult {
    return this.governance.resolveApprovalGuarded(id, input);
  }

  recordInteractionReceipt(
    interactionId: string,
    approvalId: string,
    decision: "approved" | "rejected",
    effect?: WorldApprovalEffect,
  ): void {
    this.governance.recordInteractionReceipt(interactionId, approvalId, decision, effect);
  }

  // ---- Auto-Discovered Unbound Scopes & Recent Speakers ----

  upsertDiscoveredScope(input: UpsertWorldDiscoveredScopeInput): WorldDiscoveredScope {
    return this.accountsBindings.upsertDiscoveredScope(input);
  }

  listDiscoveredScopes(): WorldDiscoveredScope[] {
    return this.accountsBindings.listDiscoveredScopes();
  }

  deleteDiscoveredScope(scopeKey: string): boolean {
    return this.accountsBindings.deleteDiscoveredScope(scopeKey);
  }

  upsertRecentSpeaker(input: UpsertWorldRecentSpeakerInput): WorldRecentSpeakerRecord {
    return this.accountsBindings.upsertRecentSpeaker(input);
  }

  listRecentSpeakers(filter?: {
    platform?: WorldPlatform;
    botId?: string;
  }): WorldRecentSpeakerRecord[] {
    return this.accountsBindings.listRecentSpeakers(filter);
  }

  // ---- Consumer Cursors ----

  getCursor(consumer: string, scopeKey: string): WorldCursorRecord | null {
    return this.automation.getCursor(consumer, scopeKey);
  }

  upsertCursor(input: UpsertWorldCursorInput): WorldCursorRecord {
    return this.automation.upsertCursor(input);
  }

  listCursors(filter?: { consumer?: string; scopeKey?: string }): WorldCursorRecord[] {
    return this.automation.listCursors(filter);
  }

  deleteCursor(consumer: string, scopeKey: string): boolean {
    return this.automation.deleteCursor(consumer, scopeKey);
  }

  // ---- Runtime Hook Filters (Inbound + Outbound) ----

  listInboundFilters(): WorldInboundFilterRule[] {
    return this.automation.listInboundFilters();
  }

  listHookFilters(filter?: {
    direction?: WorldHookFilterDirection;
    scopeKey?: string;
    bindingName?: string;
  }): WorldHookFilterRule[] {
    return this.automation.listHookFilters(filter);
  }

  findInboundFilter(name: string): WorldInboundFilterRule | null {
    return this.automation.findInboundFilter(name);
  }

  upsertInboundFilter(input: UpsertWorldInboundFilterInput): WorldInboundFilterRule {
    return this.automation.upsertInboundFilter(input);
  }

  deleteInboundFilter(name: string): boolean {
    return this.automation.deleteInboundFilter(name);
  }

  // ---- Worker Runs ----

  listWorkerRuns(filter?: { scopeKey?: string; status?: string }): WorldWorkerRunRecord[] {
    return this.automation.listWorkerRuns(filter);
  }

  findWorkerRun(sessionId: string): WorldWorkerRunRecord | null {
    return this.automation.findWorkerRun(sessionId);
  }

  upsertWorkerRun(input: UpsertWorldWorkerRunInput): WorldWorkerRunRecord {
    return this.automation.upsertWorkerRun(input);
  }

  deleteWorkerRun(sessionId: string): boolean {
    return this.automation.deleteWorkerRun(sessionId);
  }

  // ---- Interactive Questions (`world_ask_user`) ----

  listQuestions(filter?: {
    scopeKey?: string;
    status?: WorldQuestionStatus;
  }): WorldQuestionRecord[] {
    return this.governance.listQuestions(filter);
  }

  findQuestion(id: string): WorldQuestionRecord | null {
    return this.governance.findQuestion(id);
  }

  upsertQuestion(input: UpsertWorldQuestionInput): WorldQuestionRecord {
    return this.governance.upsertQuestion(input);
  }

  deleteQuestion(id: string): boolean {
    return this.governance.deleteQuestion(id);
  }

  // ---- Global Plugin Settings ----

  hasPersistedMaxConcurrentWorkers(): boolean {
    return this.automation.hasPersistedMaxConcurrentWorkers();
  }

  getGlobalSettings(fallbackMaxConcurrentWorkers?: number): WorldGlobalSettings {
    return this.automation.getGlobalSettings(fallbackMaxConcurrentWorkers);
  }

  patchGlobalSettings(patch: PatchWorldGlobalSettingsInput): WorldGlobalSettings {
    return this.automation.patchGlobalSettings(patch);
  }

  // ---- Local Filter Revisions (Zero-Git Snapshots) ----

  listFilterRevisions(ruleName: string, limit?: number): WorldFilterRevisionRecord[] {
    return this.revisionsWatermarks.listFilterRevisions(ruleName, limit);
  }

  getFilterRevision(ruleName: string, revision: number): WorldFilterRevisionRecord | null {
    return this.revisionsWatermarks.getFilterRevision(ruleName, revision);
  }

  getActiveFilterRevision(ruleName: string): WorldFilterRevisionRecord | null {
    return this.revisionsWatermarks.getActiveFilterRevision(ruleName);
  }

  recordFilterRevision(input: RecordFilterRevisionInput): WorldFilterRevisionRecord {
    return this.revisionsWatermarks.recordFilterRevision(input);
  }

  markFilterRevisionStatus(
    ruleName: string,
    revision: number,
    status: WorldFilterRevisionStatus,
  ): WorldFilterRevisionRecord | null {
    return this.revisionsWatermarks.markFilterRevisionStatus(ruleName, revision, status);
  }

  findLastHealthyFilterRevision(
    ruleName: string,
    excludeRevision?: number,
  ): WorldFilterRevisionRecord | null {
    return this.revisionsWatermarks.findLastHealthyFilterRevision(ruleName, excludeRevision);
  }

  // ---- Persistent Transport Watermarks (Offline Catch-Up) ----

  getTransportWatermark(
    accountName: string,
    scopeKey = "*",
  ): WorldTransportWatermarkRecord | null {
    return this.revisionsWatermarks.getTransportWatermark(accountName, scopeKey);
  }

  listTransportWatermarks(filter?: {
    accountName?: string;
    platform?: WorldPlatform;
  }): WorldTransportWatermarkRecord[] {
    return this.revisionsWatermarks.listTransportWatermarks(filter);
  }

  upsertTransportWatermark(input: UpsertTransportWatermarkInput): WorldTransportWatermarkRecord {
    return this.revisionsWatermarks.upsertTransportWatermark(input);
  }

  // ---- World Extensions, Snapshots & Isolated KV ----

  listExtensions(filter?: { enabled?: boolean; scopeKey?: string }): WorldExtensionRecord[] {
    return this.extensions.listExtensions(filter);
  }

  findExtension(name: string): WorldExtensionRecord | null {
    return this.extensions.findExtension(name);
  }

  upsertExtension(input: UpsertWorldExtensionInput): WorldExtensionRecord {
    return this.extensions.upsertExtension(input);
  }

  patchExtension(name: string, patch: PatchWorldExtensionInput): WorldExtensionRecord | null {
    return this.extensions.patchExtension(name, patch);
  }

  deleteExtension(name: string): boolean {
    return this.extensions.deleteExtension(name);
  }

  listExtensionRevisions(extName: string, limit?: number): WorldExtensionRevisionRecord[] {
    return this.extensions.listExtensionRevisions(extName, limit);
  }

  getExtensionRevision(extName: string, revision: number): WorldExtensionRevisionRecord | null {
    return this.extensions.getExtensionRevision(extName, revision);
  }

  getActiveExtensionRevision(extName: string): WorldExtensionRevisionRecord | null {
    return this.extensions.getActiveExtensionRevision(extName);
  }

  recordExtensionRevision(input: RecordExtensionRevisionInput): WorldExtensionRevisionRecord {
    return this.extensions.recordExtensionRevision(input);
  }

  markExtensionRevisionStatus(
    extName: string,
    revision: number,
    status: WorldExtensionRevisionStatus,
  ): WorldExtensionRevisionRecord | null {
    return this.extensions.markExtensionRevisionStatus(extName, revision, status);
  }

  findLastHealthyExtensionRevision(
    extName: string,
    excludeRevision?: number,
  ): WorldExtensionRevisionRecord | null {
    return this.extensions.findLastHealthyExtensionRevision(extName, excludeRevision);
  }

  getExtensionKv(extName: string, scopeKey: string, key: string): unknown {
    return this.extensions.getExtensionKv(extName, scopeKey, key);
  }

  setExtensionKv(extName: string, scopeKey: string, key: string, value: unknown): WorldExtensionKvEntry {
    return this.extensions.setExtensionKv(extName, scopeKey, key, value);
  }

  incrExtensionKv(
    extName: string,
    scopeKey: string,
    key: string,
    delta = 1,
  ): WorldExtensionKvEntry {
    return this.extensions.incrExtensionKv(extName, scopeKey, key, delta);
  }

  deleteExtensionKv(extName: string, scopeKey: string, key: string): boolean {
    return this.extensions.deleteExtensionKv(extName, scopeKey, key);
  }

  listExtensionKv(
    extName: string,
    opts?: { scopeKey?: string; prefix?: string; limit?: number },
  ): WorldExtensionKvEntry[] {
    return this.extensions.listExtensionKv(extName, opts);
  }

  getExtensionConfig(extName: string, scopeKey = "*"): Record<string, unknown> {
    return this.extensions.getExtensionConfig(extName, scopeKey);
  }

  setExtensionConfig(
    extName: string,
    scopeKey: string,
    config: Record<string, unknown>,
  ): WorldExtensionConfigRecord {
    return this.extensions.setExtensionConfig(extName, scopeKey, config);
  }

  listExtensionConfigs(extName: string): WorldExtensionConfigRecord[] {
    return this.extensions.listExtensionConfigs(extName);
  }

  // ---- Extension Governance: Persistent Runtime Logs & Cron Windows ----

  appendExtensionLog(entry: WorldExtensionRuntimeLogEntry): void {
    this.extGovernance.appendExtensionLog(entry);
  }

  listExtensionLogs(extName: string, limit?: number): WorldExtensionRuntimeLogEntry[] {
    return this.extGovernance.listExtensionLogs(extName, limit);
  }

  getExtensionLogStats(extName: string): WorldExtensionRuntimeLogStats {
    return this.extGovernance.getExtensionLogStats(extName);
  }

  clearExtensionLogs(extName: string): void {
    this.extGovernance.clearExtensionLogs(extName);
  }

  getExtensionScheduleRun(
    extName: string,
    scheduleId: string,
  ): WorldExtensionScheduleRunRecord | null {
    return this.extGovernance.getExtensionScheduleRun(extName, scheduleId);
  }

  recordExtensionScheduleRun(
    extName: string,
    scheduleId: string,
    windowKey: string,
    triggeredAt?: string,
  ): void {
    this.extGovernance.recordExtensionScheduleRun(extName, scheduleId, windowKey, triggeredAt);
  }

  deleteExtensionGovernanceData(extName: string): void {
    this.extGovernance.deleteExtensionGovernanceData(extName);
  }

  getMetaValue(key: string): string | null {
    this.ensureSchema();
    return getWorldMeta(this.db, key);
  }

  setMetaValue(key: string, value: string): void {
    this.ensureSchema();
    setWorldMeta(this.db, key, value);
  }
}
