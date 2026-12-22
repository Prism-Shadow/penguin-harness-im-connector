/**
 * World Extension Manager — Lifecycle, Safe Disk Persistence, Hot Reload,
 * Isolated KV, Revisions, 3-Strike Auto-Rollback & 6-Stage Dispatch (C3).
 *
 * Strict DAG: imports ONLY `node:*`, `../shared/vocabulary.js`, `../storage/index.js`,
 * `./hook-filters.js`, `./filter-source.js`, `./command-registry.js`,
 * `./extension-host.js`, `./extension-storage.js`, `./extension-templates.js`,
 * and `./runtime-bridge.js`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MessagingHistory, WorldState } from "../storage/index.js";
import type {
  WorldApprovalEffect,
  WorldApprovalRecord,
  WorldEvent,
  WorldExtensionDataFileInfo,
  WorldExtensionDecision,
  WorldExtensionDryRunInput,
  WorldExtensionDryRunResult,
  WorldExtensionHookName,
  WorldExtensionKvEntry,
  WorldExtensionMode,
  WorldExtensionPackageFileInfo,
  WorldExtensionPackageKind,
  WorldExtensionRecord,
  WorldExtensionReplyFile,
  WorldExtensionRevisionRecord,
  WorldExtensionRevisionSource,
  WorldExtensionRuntimeLogEntry,
  WorldExtensionRuntimeLogStats,
  WorldExtensionScopeInfo,
  WorldExtensionScopePolicy,
  WorldExtensionSessionRunResult,
  WorldExtensionTemplateInfo,
  WorldOutboxReceipt,
  WorldPlatform,
  WorldRegisteredCommandInfo,
} from "../shared/vocabulary.js";
import { sha256Text } from "./filter-source.js";
import { WorldCommandRegistry } from "./command-registry.js";
import {
  buildRuntimeLogEntry,
  matchesExtensionScope,
  normalizeScopePolicy,
  runMissedScheduleCatchUp,
} from "./extension-governance.js";
import {
  DEFAULT_EXTENSION_CIRCUIT_BREAKER_THRESHOLD,
  ExtensionCircuitBreaker,
  WorldExtensionHost,
  type ExtensionInvokeResult,
} from "./extension-host.js";
import { RestrictedExtensionHost, type WorldExtensionHostLike } from "./extension-restricted-host.js";
import type { RemotePlatformAttachmentDownloader } from "./extension-interactive-helpers.js";
import {
  buildExtensionHostCallbacks,
  collectExtensionScopes,
  listExtensionDataFiles,
  listPackageSourceFiles,
  readExtensionDataFile,
  readPackageSourceFile,
  removeExtensionFromDisk,
  resolveDataFileDownload,
  resolveExtensionDataDir,
  resolveMergedConfig,
  resolveReplyFilesToAttachments,
  syncDiscoveredDiskExtensions,
  validateExtPackageName,
  writeDirectoryPackageFiles,
  writePackageSourceFile,
  type DataFileDownloadInfo,
} from "./extension-packages.js";
import {
  applyExtensionWriteApproval,
  commitLoadedExtensionRecord,
  executeDryRunExtension,
  executeReloadExtension,
  executeRollbackExtension,
  executeSaveExtensionSource,
  handleExtensionCircuitBreakerFailure,
  MAX_RUNTIME_LOGS_PER_EXT,
  resolveSafeExtensionPath,
  runBeforeSendStage,
  runOrderedEventStage,
  sortExtensionsByPriority,
  validateExtensionSyntax,
  WORLD_EXTENSIONS_DIRNAME,
} from "./extension-storage.js";
import { listExtensionTemplates, renderExtensionTemplate } from "./extension-templates.js";
import {
  WorldControllerError,
  type ActivityRecordInput,
  type WorldProactiveSendAttachment,
} from "./runtime-bridge.js";

export interface WorldExtensionManagerDeps {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  dataRoot?: string;
  now?: () => number;
  log?: (line: string) => void;
  recordActivity?: (input: ActivityRecordInput) => void;
  listScopes?: (filter?: { platform?: WorldPlatform; enabledOnly?: boolean }) => WorldExtensionScopeInfo[];
  readHistory?: (scopeKey: string, opts?: Record<string, unknown>) => Promise<unknown> | unknown;
  sendProactive?: (
    scopeKey: string,
    text: string,
    opts?: { markdown?: boolean; attachments?: WorldProactiveSendAttachment[] },
  ) => Promise<unknown>;
  callAction?: (scopeKey: string, action: string, args?: Record<string, unknown>) => Promise<unknown> | unknown;
  askUser?: (scopeKey: string, question: string, options: unknown[]) => Promise<unknown> | unknown;
  runSessionTask?: (args: {
    extName: string;
    scopeKey: string;
    prompt: string;
    skillText?: string;
    isolate?: boolean;
    timeoutMs?: number;
    json?: boolean;
    messageId?: string;
  }) => Promise<WorldExtensionSessionRunResult>;
  downloadPlatformAttachment?: RemotePlatformAttachmentDownloader;
  isTrustedController?: (platform: WorldPlatform, botId: string, senderId?: string) => boolean;
  invokeTimeoutMs?: number;
  circuitBreakerThreshold?: number;
  minScheduleIntervalMs?: number;
}

export interface SaveDirectoryPackageInput {
  name: string;
  manifest?: Record<string, unknown>;
  entrySource: string;
  skillMd?: string;
  files?: Record<string, string>;
  scopeKey?: string;
  title?: string;
  description?: string;
  mode?: WorldExtensionMode;
  enabled?: boolean;
  note?: string;
  source?: WorldExtensionRevisionSource;
}

export interface SaveExtensionSourceInput {
  name: string;
  sourceCode: string;
  scopeKey?: string;
  title?: string;
  description?: string;
  mode?: WorldExtensionMode;
  enabled?: boolean;
  note?: string;
  source?: WorldExtensionRevisionSource;
}

export interface ScaffoldExtensionInput {
  name: string;
  templateId?: string;
  scopeKey?: string;
  title?: string;
  description?: string;
  mode?: WorldExtensionMode;
  enabled?: boolean;
  note?: string;
}

export interface ReadExtensionSourceResult {
  extension: WorldExtensionRecord;
  sourceCode: string;
  sha256: string;
}

export interface ExtensionPreGateDispatchResult {
  handled: boolean;
  decision: WorldExtensionDecision;
  extName?: string;
  commandName?: string;
  waiterConsumed?: boolean;
  isBuiltinCommand?: boolean;
  permissionDenied?: boolean;
  error?: string;
}

export interface ExtensionStageDispatchResult {
  handled: boolean;
  decision: WorldExtensionDecision;
  extName?: string;
  error?: string;
}

export interface WorldBeforeSendPayload {
  scopeKey: string;
  platform: WorldPlatform;
  sessionId: string;
  bindingName: string;
  source: "inbound_reply" | "desktop_sync";
  text: string;
  markdown: boolean;
  origin: Record<string, unknown>;
}

/** Manages World extensions, persistence, hot reload, KV, revisions, and 6-stage dispatch. */
export class WorldExtensionManager {
  private readonly commandRegistry = new WorldCommandRegistry();
  private readonly circuitBreaker: ExtensionCircuitBreaker;
  private readonly host: WorldExtensionHost;
  private readonly restrictedHost: RestrictedExtensionHost;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  private resolvedExtensionsDir: string | null = null;
  private ownedTempRoot: string | null = null;

  constructor(private readonly deps: WorldExtensionManagerDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.log = deps.log ?? (() => {});
    this.circuitBreaker = new ExtensionCircuitBreaker(
      deps.circuitBreakerThreshold ?? DEFAULT_EXTENSION_CIRCUIT_BREAKER_THRESHOLD,
    );
    const hostOpts = {
      extensionsDir: () => this.getExtensionsDir(),
      defaultTimeoutMs: deps.invokeTimeoutMs,
      minScheduleIntervalMs: deps.minScheduleIntervalMs,
      log: this.log,
      callbacks: buildExtensionHostCallbacks({
        worldState: deps.worldState,
        messagingHistory: deps.messagingHistory,
        getExtensionsDir: () => this.getExtensionsDir(),
        now: this.now,
        log: this.log,
        ...(deps.listScopes ? { listScopes: deps.listScopes } : {}),
        ...(deps.readHistory ? { readHistory: deps.readHistory } : {}),
        ...(deps.sendProactive ? { sendProactive: deps.sendProactive } : {}),
        ...(deps.callAction ? { callAction: deps.callAction } : {}),
        ...(deps.askUser ? { askUser: deps.askUser } : {}),
        ...(deps.runSessionTask ? { runSessionTask: deps.runSessionTask } : {}),
        ...(deps.downloadPlatformAttachment ? { downloadPlatformAttachment: deps.downloadPlatformAttachment } : {}),
        onScheduleTick: async (extName, scheduleId, scopeKey, meta) => {
          await this.handleScheduleTick(extName, scheduleId, scopeKey, meta);
        },
      }),
    };
    this.host = new WorldExtensionHost(hostOpts);
    this.restrictedHost = new RestrictedExtensionHost(hostOpts);
  }

  getCommandRegistry(): WorldCommandRegistry { return this.commandRegistry; }
  getHost(): WorldExtensionHost { return this.host; }
  getRestrictedHost(): RestrictedExtensionHost { return this.restrictedHost; }
  getHostForMode(mode: WorldExtensionMode): WorldExtensionHostLike { return mode === "restricted" ? this.restrictedHost : this.host; }
  getHostForExtension(ext: Pick<WorldExtensionRecord, "mode">): WorldExtensionHostLike { return this.getHostForMode(ext.mode); }
  getWorkerPid(): number | null { return this.host.getWorkerPid() ?? this.restrictedHost.getWorkerPid(); }
  getStandardWorkerPid(): number | null { return this.host.getWorkerPid(); }
  getRestrictedWorkerPid(): number | null { return this.restrictedHost.getWorkerPid(); }
  listTemplates(): WorldExtensionTemplateInfo[] { return listExtensionTemplates(); }
  listExtensions(filter?: { enabled?: boolean; scopeKey?: string }): WorldExtensionRecord[] {
    return this.deps.worldState.listExtensions(filter);
  }
  findExtension(name: string): WorldExtensionRecord | null { return this.deps.worldState.findExtension(name); }
  listCommands(scopeKey?: string): WorldRegisteredCommandInfo[] { return this.commandRegistry.listCommands(scopeKey); }
  formatHelpMessage(scopeKey: string): string { return this.commandRegistry.formatHelpMessage(scopeKey); }
  listRevisions(name: string, limit?: number): WorldExtensionRevisionRecord[] { return this.deps.worldState.listExtensionRevisions(name, limit); }
  listExtensionKv(name: string, opts?: { scopeKey?: string; prefix?: string; limit?: number }): WorldExtensionKvEntry[] { return this.deps.worldState.listExtensionKv(name, opts); }
  listExtensionLogs(name: string, limit = MAX_RUNTIME_LOGS_PER_EXT): WorldExtensionRuntimeLogEntry[] { return this.deps.worldState.listExtensionLogs(name, limit); }
  getExtensionLogStats(name: string): WorldExtensionRuntimeLogStats { return this.deps.worldState.getExtensionLogStats(name); }
  clearExtensionLogs(name: string): void { this.deps.worldState.clearExtensionLogs(name); }
  listKnownScopes(filter?: { platform?: WorldPlatform; enabledOnly?: boolean }): WorldExtensionScopeInfo[] {
    return this.deps.listScopes ? this.deps.listScopes(filter) : collectExtensionScopes(this.deps.worldState, filter);
  }

  /** Lazily resolves `<dataRoot>/world-extensions` (or a private temp dir for `:memory:` tests). */
  getExtensionsDir(): string {
    if (this.resolvedExtensionsDir) return this.resolvedExtensionsDir;
    const explicitRoot = this.deps.dataRoot?.trim();
    if (explicitRoot) {
      this.resolvedExtensionsDir = path.join(path.resolve(explicitRoot), WORLD_EXTENSIONS_DIRNAME);
      return this.resolvedExtensionsDir;
    }
    this.ownedTempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "world-ext-runtime-"));
    this.resolvedExtensionsDir = path.join(this.ownedTempRoot, WORLD_EXTENSIONS_DIRNAME);
    return this.resolvedExtensionsDir;
  }

  resolveSafeExtensionPath(rawName: string): { safeName: string; filePath: string } {
    return resolveSafeExtensionPath(this.getExtensionsDir(), rawName);
  }

  validateExtensionSyntax(sourceCode: string, label = "extension.mjs"): void {
    validateExtensionSyntax(this.getExtensionsDir(), sourceCode, label);
  }

  /** Hydrates disk & persisted extensions on startup (lazy: does NOT spawn worker if none active). */
  async hydrateExtensions(): Promise<void> {
    syncDiscoveredDiskExtensions(this.deps.worldState, this.getExtensionsDir());
    const all = this.deps.worldState.listExtensions();
    this.commandRegistry.syncFromExtensions(all);
    const active = all.filter((e) => e.enabled && e.status !== "tripped" && e.status !== "disabled");
    for (const ext of active) {
      if (!ext.filePath || !fs.existsSync(ext.filePath)) continue;
      try {
        const loaded = await this.getHostForMode(ext.mode).loadExtension(ext.name, ext.filePath);
        const packageKind: WorldExtensionPackageKind = loaded.manifest.packageKind ?? ext.packageKind ?? "single_file";
        this.deps.worldState.patchExtension(ext.name, {
          title: loaded.manifest.title || ext.title,
          description: loaded.manifest.description || ext.description,
          manifest: loaded.manifest,
          packageKind,
          status: "active",
          lastError: null,
        });
      } catch (err) {
        this.deps.worldState.patchExtension(ext.name, {
          status: "error",
          lastError: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.syncRuntimeRegistries();
    await runMissedScheduleCatchUp({
      extensions: this.deps.worldState.listExtensions({ enabled: true }),
      nowMs: this.now(),
      getLastRun: (extName, scheduleId) => this.deps.worldState.getExtensionScheduleRun(extName, scheduleId),
      onMissedWindow: async (ext, schedule, windowKey) => {
        await this.handleScheduleTick(ext.name, schedule.id, ext.scopeKey, {
          windowKey,
          ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
          catchUp: true,
        });
      },
      log: this.log,
    });
  }

  private syncRuntimeRegistries(): void {
    const all = this.deps.worldState.listExtensions();
    this.commandRegistry.syncFromExtensions(all);
    this.host.syncSchedules(all);
  }

  /** Syntax-checks, saves atomically, hot-loads in worker, records revision, and syncs registries. */
  async saveExtensionSource(
    input: SaveExtensionSourceInput,
  ): Promise<{ extension: WorldExtensionRecord; revision: WorldExtensionRevisionRecord }> {
    const baseName = input.name.trim().replace(/\.mjs$/i, "");
    const existing = baseName ? this.deps.worldState.findExtension(baseName) : null;
    const targetMode: WorldExtensionMode = input.mode ?? existing?.mode ?? "standard";
    const saved = await executeSaveExtensionSource({
      worldState: this.deps.worldState,
      host: this.getHostForMode(targetMode),
      circuitBreaker: this.circuitBreaker,
      extensionsDir: this.getExtensionsDir(),
      syncRegistries: () => this.syncRuntimeRegistries(),
      ...(this.deps.recordActivity ? { recordActivity: this.deps.recordActivity } : {}),
      input,
    });
    if (existing && existing.mode !== targetMode) {
      await this.getHostForMode(existing.mode).unloadExtension(saved.extension.name);
    }
    return saved;
  }

  /** Scaffolds a new extension from one of the 4 built-in ESM templates and activates it. */
  async scaffoldExtension(
    input: ScaffoldExtensionInput,
  ): Promise<{ extension: WorldExtensionRecord; revision: WorldExtensionRevisionRecord; template: WorldExtensionTemplateInfo }> {
    const rendered = renderExtensionTemplate(input.templateId ?? "point-checkin", {
      name: input.name,
      ...(input.title ? { title: input.title } : {}),
      ...(input.description ? { description: input.description } : {}),
    });
    const saved = await this.saveExtensionSource({
      name: input.name,
      sourceCode: rendered.sourceCode,
      ...(input.scopeKey ? { scopeKey: input.scopeKey } : {}),
      title: input.title ?? rendered.template.title,
      description: input.description ?? rendered.template.description,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      note: input.note ?? `template:${rendered.template.id}`,
      source: "template",
    });
    return { ...saved, template: rendered.template };
  }

  readExtensionSource(name: string): ReadExtensionSourceResult {
    const ext = this.requireExtension(name);
    let sourceCode: string;
    if (ext.filePath && fs.existsSync(ext.filePath)) {
      sourceCode = fs.readFileSync(ext.filePath, "utf8");
    } else {
      const rev =
        this.deps.worldState.getActiveExtensionRevision(ext.name) ??
        this.deps.worldState.listExtensionRevisions(ext.name, 1)[0];
      if (!rev) throw new WorldControllerError(404, "extension_source_not_found", `扩展「${ext.name}」的源码文件不存在。`);
      sourceCode = rev.sourceCode;
    }
    return { extension: ext, sourceCode, sha256: sha256Text(sourceCode) };
  }

  async rollbackExtension(
    name: string,
    revisionNumber: number,
  ): Promise<{ extension: WorldExtensionRecord; revision: WorldExtensionRevisionRecord }> {
    const ext = this.requireExtension(name);
    return await executeRollbackExtension({
      worldState: this.deps.worldState,
      host: this.getHostForMode(ext.mode),
      circuitBreaker: this.circuitBreaker,
      extensionsDir: this.getExtensionsDir(),
      ext,
      revisionNumber,
      syncRegistries: () => this.syncRuntimeRegistries(),
      ...(this.deps.recordActivity ? { recordActivity: this.deps.recordActivity } : {}),
    });
  }

  /** Saves a Level 2 layered directory package (`manifest.json` + `index.mjs` + optional `SKILL.md` & `lib/*`). */
  async saveDirectoryPackage(
    input: SaveDirectoryPackageInput,
  ): Promise<{ extension: WorldExtensionRecord; revision: WorldExtensionRevisionRecord }> {
    const { safeName, entryPath } = writeDirectoryPackageFiles({
      extensionsDir: this.getExtensionsDir(),
      name: input.name,
      ...(input.manifest ? { manifest: input.manifest } : {}),
      entrySource: input.entrySource,
      ...(input.skillMd !== undefined ? { skillMd: input.skillMd } : {}),
      ...(input.files ? { files: input.files } : {}),
    });
    const existing = this.deps.worldState.findExtension(safeName);
    const targetMode: WorldExtensionMode = input.mode ?? existing?.mode ?? "standard";
    const targetHost = this.getHostForMode(targetMode);
    if (existing && targetHost.getWorkerPid() !== null) await targetHost.restartWorker();
    const loaded = await targetHost.loadExtension(safeName, entryPath);
    const saved = await commitLoadedExtensionRecord({
      worldState: this.deps.worldState,
      host: targetHost,
      circuitBreaker: this.circuitBreaker,
      syncRegistries: () => this.syncRuntimeRegistries(),
      safeName,
      filePath: entryPath,
      sourceCode: input.entrySource,
      manifest: loaded.manifest,
      packageKind: "directory",
      existing,
      ...(input.scopeKey !== undefined ? { scopeKey: input.scopeKey } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      note: input.note?.trim() || (existing ? "package-update" : "package-create"),
      ...(input.source !== undefined ? { source: input.source } : {}),
    });
    if (existing && existing.mode !== targetMode) await this.getHostForMode(existing.mode).unloadExtension(safeName);
    return saved;
  }

  listPackageFiles(name: string): WorldExtensionPackageFileInfo[] {
    const ext = this.requireExtension(name);
    if (ext.packageKind === "directory" && ext.packageDir) return listPackageSourceFiles(ext.packageDir);
    if (!ext.filePath || !fs.existsSync(ext.filePath)) return [];
    const stat = fs.statSync(ext.filePath);
    return [{ relPath: path.basename(ext.filePath), size: stat.size, editable: true, updatedAt: stat.mtime.toISOString() }];
  }

  readPackageFile(name: string, relPath: string): { relPath: string; content: string; size: number; updatedAt: string } {
    const ext = this.requireExtension(name);
    if (ext.packageKind !== "directory" || !ext.packageDir) {
      throw new WorldControllerError(400, "not_directory_package", `扩展「${ext.name}」为单文件扩展，请使用源码读写接口。`);
    }
    return readPackageSourceFile(ext.packageDir, relPath);
  }

  async writePackageFile(
    name: string,
    relPath: string,
    content: string,
  ): Promise<{ extension: WorldExtensionRecord; file: { relPath: string; size: number; updatedAt: string } }> {
    const ext = this.requireExtension(name);
    if (ext.packageKind !== "directory" || !ext.packageDir) {
      throw new WorldControllerError(400, "not_directory_package", `扩展「${ext.name}」为单文件扩展，不支持目录包文件写入。`);
    }
    const written = writePackageSourceFile(this.getExtensionsDir(), ext.packageDir, relPath, content);
    const needsReload = written.relPath === "manifest.json" || written.relPath.endsWith(".mjs") || written.relPath.endsWith(".js");
    const updated = needsReload ? await this.reloadExtension(ext.name) : ext;
    return { extension: updated, file: { relPath: written.relPath, size: written.size, updatedAt: written.updatedAt } };
  }

  getExtensionConfig(name: string, scopeKey?: string): Record<string, unknown> {
    const ext = this.deps.worldState.findExtension(name.trim());
    if (!ext) return {};
    return resolveMergedConfig(this.deps.worldState, ext, scopeKey);
  }

  patchExtensionConfig(name: string, patch: Record<string, unknown>, scopeKey = "*"): Record<string, unknown> {
    const ext = this.requireExtension(name);
    const scope = scopeKey.trim() || "*";
    const current = this.deps.worldState.getExtensionConfig(ext.name, scope);
    const next = { ...current, ...patch };
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined) delete next[k];
    }
    this.deps.worldState.setExtensionConfig(ext.name, scope, next);
    return resolveMergedConfig(this.deps.worldState, ext, scope);
  }

  private resolveDataDirForExtension(name: string): string {
    const ext = this.deps.worldState.findExtension(name.trim());
    const kind: WorldExtensionPackageKind = ext?.packageKind ?? "single_file";
    return resolveExtensionDataDir(this.getExtensionsDir(), ext?.name ?? validateExtPackageName(name), kind);
  }

  listDataFiles(name: string, prefix?: string): WorldExtensionDataFileInfo[] {
    const ext = this.deps.worldState.findExtension(name.trim());
    const safeName = ext?.name ?? validateExtPackageName(name);
    return listExtensionDataFiles(this.resolveDataDirForExtension(safeName), safeName, prefix);
  }

  readDataFile(name: string, relPath: string): string | null {
    return readExtensionDataFile(this.resolveDataDirForExtension(name), relPath);
  }

  getDataFileDownload(name: string, relPath: string): DataFileDownloadInfo {
    const ext = this.requireExtension(name);
    return resolveDataFileDownload(this.resolveDataDirForExtension(ext.name), ext.name, relPath);
  }

  resolveReplyAttachments(extName: string, files?: readonly WorldExtensionReplyFile[]): WorldProactiveSendAttachment[] {
    return resolveReplyFilesToAttachments(this.resolveDataDirForExtension(extName), files);
  }

  async reloadExtension(name: string): Promise<WorldExtensionRecord> {
    const { extension, sourceCode, sha256 } = this.readExtensionSource(name);
    return await executeReloadExtension({
      worldState: this.deps.worldState,
      host: this.getHostForMode(extension.mode),
      circuitBreaker: this.circuitBreaker,
      extensionsDir: this.getExtensionsDir(),
      extension,
      sourceCode,
      sha256,
      syncRegistries: () => this.syncRuntimeRegistries(),
    });
  }

  async toggleExtension(name: string, enabled: boolean): Promise<WorldExtensionRecord> {
    const ext = this.requireExtension(name);
    const targetHost = this.getHostForMode(ext.mode);
    let manifest = ext.manifest;
    if (enabled) manifest = (await targetHost.loadExtension(ext.name, ext.filePath)).manifest;
    else await targetHost.unloadExtension(ext.name);

    const updated = this.deps.worldState.patchExtension(ext.name, {
      enabled,
      status: enabled ? "active" : "disabled",
      consecutiveFailures: 0,
      manifest,
      lastError: null,
    })!;
    this.circuitBreaker.reset(ext.name);
    this.syncRuntimeRegistries();
    return updated;
  }

  setExtensionMode(name: string, mode: WorldExtensionMode): WorldExtensionRecord {
    const ext = this.requireExtension(name);
    const normalized: WorldExtensionMode = mode === "restricted" ? "restricted" : "standard";
    const updated = this.deps.worldState.patchExtension(ext.name, { mode: normalized })!;
    if (ext.mode !== normalized) {
      void this.getHostForMode(ext.mode).unloadExtension(ext.name).catch(() => {});
      if (updated.enabled && updated.filePath && fs.existsSync(updated.filePath)) {
        void this.getHostForMode(normalized).loadExtension(updated.name, updated.filePath).catch((err) => {
          this.log(`[world:ext] mode switch load failed for ${updated.name}: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    }
    this.deps.recordActivity?.({
      kind: "extension",
      status: "ok",
      summary: `扩展「${updated.title}」运行模式已切换为 ${normalized === "restricted" ? "受限（禁止外网）" : "标准"}`,
    });
    return updated;
  }

  setExtensionScopePolicy(name: string, scopePolicy: WorldExtensionScopePolicy | null): WorldExtensionRecord {
    const ext = this.requireExtension(name);
    const normalized = scopePolicy === null ? null : normalizeScopePolicy(scopePolicy);
    if (scopePolicy !== null && !normalized) {
      throw new WorldControllerError(400, "invalid_scope_policy", "无效的作用域策略：mode 必须为 all / only / except。");
    }
    const updated = this.deps.worldState.patchExtension(ext.name, { scopePolicy: normalized })!;
    this.syncRuntimeRegistries();
    this.deps.recordActivity?.({
      kind: "extension",
      status: "ok",
      summary: `扩展「${updated.title}」作用域策略已更新为 ${normalized ? `${normalized.mode}(${normalized.scopes.length})` : "默认"}`,
    });
    return updated;
  }

  async deleteExtension(name: string): Promise<boolean> {
    const ext = this.deps.worldState.findExtension(name.trim());
    if (!ext) return false;
    await Promise.all([this.host.unloadExtension(ext.name), this.restrictedHost.unloadExtension(ext.name)]);
    this.circuitBreaker.reset(ext.name);
    const deleted = this.deps.worldState.deleteExtension(ext.name);
    this.deps.worldState.deleteExtensionGovernanceData(ext.name);
    removeExtensionFromDisk(this.getExtensionsDir(), ext);
    this.syncRuntimeRegistries();
    if (deleted) {
      this.deps.recordActivity?.({ kind: "extension", status: "ok", summary: `已删除扩展「${ext.title}」（${ext.name}）` });
    }
    return deleted;
  }

  /** Zero-side-effect dry-run sandbox for an extension (never sends externally or mutates KV). */
  async dryRunExtension(name: string, input: WorldExtensionDryRunInput = {}): Promise<WorldExtensionDryRunResult> {
    const ext = this.requireExtension(name);
    return await executeDryRunExtension({
      host: this.getHostForMode(ext.mode),
      commandRegistry: this.commandRegistry,
      nowMs: this.now(),
      ext,
      input,
    });
  }

  async handleScheduleTick(
    extName: string,
    scheduleId: string,
    scopeKey: string,
    meta?: { windowKey?: string; timezone?: string; catchUp?: boolean },
  ): Promise<void> {
    if (meta?.windowKey) {
      const prev = this.deps.worldState.getExtensionScheduleRun(extName, scheduleId);
      if (prev?.windowKey === meta.windowKey) return;
    }
    try {
      await this.triggerScheduleNow(extName, scheduleId, scopeKey, meta);
      if (meta?.windowKey) {
        this.deps.worldState.recordExtensionScheduleRun(
          extName,
          scheduleId,
          meta.windowKey,
          new Date(this.now()).toISOString(),
        );
      }
    } catch (err) {
      this.log(`[world:ext] scheduled run failed for ${extName}/${scheduleId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async triggerScheduleNow(
    extName: string,
    scheduleId: string,
    scopeKey?: string,
    meta?: { windowKey?: string; timezone?: string; catchUp?: boolean },
  ): Promise<ExtensionInvokeResult> {
    const ext = this.requireExtension(extName);
    const targetScope = scopeKey?.trim() || ext.scopeKey || "*";
    return await this.invokeWithCircuitBreaker(ext, "onSchedule", targetScope, {
      id: scheduleId,
      scheduleId,
      scopeKey: targetScope,
      triggeredAt: new Date(this.now()).toISOString(),
      ...(meta?.windowKey ? { windowKey: meta.windowKey } : {}),
      ...(meta?.catchUp ? { catchUp: true } : {}),
    });
  }

  // ---- 6-Stage Extension Dispatchers ----

  /** Stage 1-2 (Pre-Gate): waitNextMessage -> extension command -> onEvent. Runs before mention/discover gates. */
  async dispatchPreGateEvent(event: WorldEvent): Promise<ExtensionPreGateDispatchResult> {
    if (this.host.tryConsumeWaiter(event) || this.restrictedHost.tryConsumeWaiter(event)) {
      return { handled: true, waiterConsumed: true, decision: { action: "drop", reason: "extension_waiter_consumed" } };
    }

    const resolved = event.text ? this.commandRegistry.resolveCommand(event.text, event.scopeKey) : null;
    if (resolved?.kind === "builtin") {
      return { handled: false, isBuiltinCommand: true, decision: { action: "next" } };
    }

    if (resolved?.kind === "extension" && resolved.spec.extensionName) {
      const ext = this.deps.worldState.findExtension(resolved.spec.extensionName);
      if (
        ext &&
        ext.enabled &&
        ext.status !== "tripped" &&
        ext.status !== "disabled" &&
        matchesExtensionScope(ext, event.scopeKey)
      ) {
        const isTrustedOwner =
          event.senderTrustTier === "trusted_controller" || event.senderTrustTier === "local_desktop";
        const perm = this.commandRegistry.checkPermission(resolved.spec, event.chatKind, isTrustedOwner);
        if (!perm.allowed) {
          return {
            handled: true,
            extName: ext.name,
            commandName: resolved.spec.name,
            permissionDenied: true,
            decision: {
              action: "reply",
              text: perm.denyMessage ?? `权限不足，无法执行 /${resolved.spec.name}。`,
              reason: perm.reason,
            },
          };
        }
        try {
          const res = await this.invokeWithCircuitBreaker(ext, "onCommand", event.scopeKey, {
            command: resolved.call,
            event,
          });
          return {
            handled: res.decision.action !== "next",
            decision: res.decision,
            extName: ext.name,
            commandName: resolved.spec.name,
          };
        } catch (err) {
          return {
            handled: false,
            decision: { action: "next" },
            extName: ext.name,
            commandName: resolved.spec.name,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    return await this.runOrderedHookStage("onEvent", event);
  }

  /** Stage 3 (Before Agent): runs after binding/mention gate, prior to Session FIFO dispatch. */
  async dispatchBeforeAgent(event: WorldEvent): Promise<ExtensionStageDispatchResult> {
    return await this.runOrderedHookStage("onBeforeAgent", event);
  }

  /** Stage 4 (Before Send): STRICT FAIL-CLOSED on error/timeout — drops outbound to prevent raw leaks. */
  async dispatchBeforeSend(payload: WorldBeforeSendPayload): Promise<WorldExtensionDecision> {
    return await runBeforeSendStage({
      candidates: this.getActiveHookExtensions("onBeforeSend", payload.scopeKey),
      payload: payload as unknown as { scopeKey: string; platform: WorldPlatform; sessionId: string; text: string; markdown: boolean; [k: string]: unknown },
      invoke: (ext, hook, sk, p) => this.invokeWithCircuitBreaker(ext, hook, sk, p),
      ...(this.deps.recordActivity ? { recordActivity: this.deps.recordActivity } : {}),
    });
  }

  /** Stage 5 (After Send): fire-and-forget post-delivery observer hook. */
  async dispatchAfterSend(receipt: WorldOutboxReceipt): Promise<void> {
    const candidates = this.getActiveHookExtensions("onAfterSend", receipt.scopeKey);
    for (const ext of candidates) {
      await this.invokeWithCircuitBreaker(ext, "onAfterSend", receipt.scopeKey, receipt).catch(() => {});
    }
  }

  /** Executes an approved `extension_write` local approval request safely. */
  async executeExtensionWriteApproval(approval: WorldApprovalRecord): Promise<WorldApprovalEffect> {
    return await applyExtensionWriteApproval(approval, (input) => this.saveExtensionSource(input));
  }

  private getActiveHookExtensions(hook: WorldExtensionHookName, scopeKey: string): WorldExtensionRecord[] {
    const active = this.deps.worldState
      .listExtensions({ enabled: true })
      .filter(
        (ext) =>
          ext.status !== "tripped" &&
          ext.status !== "disabled" &&
          ext.manifest.hooks.includes(hook) &&
          matchesExtensionScope(ext, scopeKey),
      );
    return sortExtensionsByPriority(active);
  }

  private async runOrderedHookStage(
    hook: "onEvent" | "onBeforeAgent",
    baseEvent: WorldEvent,
  ): Promise<ExtensionStageDispatchResult> {
    return await runOrderedEventStage({
      hook,
      candidates: this.getActiveHookExtensions(hook, baseEvent.scopeKey),
      baseEvent,
      invoke: (ext, h, sk, p) => this.invokeWithCircuitBreaker(ext, h, sk, p),
      log: this.log,
    });
  }

  private async invokeWithCircuitBreaker(
    ext: WorldExtensionRecord,
    hook: WorldExtensionHookName,
    scopeKey: string,
    payload: unknown,
  ): Promise<ExtensionInvokeResult> {
    const startedAt = Date.now();
    const targetHost = this.getHostForMode(ext.mode);
    try {
      const res = await targetHost.invoke({
        name: ext.name,
        hook,
        payload,
        mode: ext.mode,
        scopeKey,
        filePath: ext.filePath,
      });
      this.circuitBreaker.recordSuccess(ext.name);
      this.deps.worldState.appendExtensionLog(
        buildRuntimeLogEntry({
          extName: ext.name,
          hook,
          scopeKey,
          nowMs: this.now(),
          durationMs: res.durationMs,
          sessionRuns: res.sessionRuns ?? 0,
          decision: res.decision,
          ...(res.repliedText !== undefined ? { repliedText: res.repliedText } : {}),
          ...(res.handoffPrompt !== undefined ? { handoffPrompt: res.handoffPrompt } : {}),
          logs: res.logs,
        }),
      );
      if (ext.consecutiveFailures > 0 || ext.lastError) {
        this.deps.worldState.patchExtension(ext.name, {
          consecutiveFailures: 0,
          lastError: null,
          status: ext.enabled ? "active" : "disabled",
        });
      }
      return res;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const errSessions = (err as { sessionRuns?: number } | null)?.sessionRuns ?? 0;
      this.deps.worldState.appendExtensionLog(
        buildRuntimeLogEntry({
          extName: ext.name,
          hook,
          scopeKey,
          nowMs: this.now(),
          durationMs: Math.max(0, Date.now() - startedAt),
          sessionRuns: errSessions,
          error: errMsg,
        }),
      );
      await handleExtensionCircuitBreakerFailure({
        worldState: this.deps.worldState,
        host: targetHost,
        circuitBreaker: this.circuitBreaker,
        syncRegistries: () => this.syncRuntimeRegistries(),
        recordActivity: this.deps.recordActivity,
        log: this.log,
        ext,
        hook,
        errMsg,
      });
      throw err;
    }
  }

  private requireExtension(name: string): WorldExtensionRecord {
    const trimmed = name.trim();
    const ext = this.deps.worldState.findExtension(trimmed);
    if (!ext) throw new WorldControllerError(404, "extension_not_found", `未找到名为「${trimmed}」的扩展插件。`);
    return ext;
  }

  /** Stops both worker processes, clears schedules/waiters, and cleans up owned temp dirs. */
  dispose(): void {
    this.host.stop();
    this.restrictedHost.stop();
    if (this.ownedTempRoot) {
      const dir = this.ownedTempRoot;
      this.ownedTempRoot = null;
      this.resolvedExtensionsDir = null;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore transient Windows file lock during cleanup
      }
    }
  }

  async stopAsync(): Promise<void> {
    await Promise.all([this.host.stopAsync(), this.restrictedHost.stopAsync()]);
    this.dispose();
  }
}
