/**
 * World Extension Manager — Lifecycle, Safe Disk Persistence, Hot Reload,
 * Isolated KV, Revisions, 3-Strike Auto-Rollback & 6-Stage Dispatch (C3/C28).
 *
 * Strict DAG: imports ONLY `node:*`, `../shared/vocabulary.js`, `../storage/index.js`,
 * `./filter-source.js`, `./command-registry.js`, `./extension-governance.js`,
 * `./extension-host.js`, `./extension-restricted-host.js`, `./extension-scheduler.js`,
 * `./extension-packages.js`, `./extension-storage.js`, `./extension-templates.js`,
 * and `./runtime-bridge.js`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MessagingHistory, WorldState } from "../storage/index.js";
import type {
  WorldApprovalEffect, WorldApprovalRecord, WorldEvent, WorldExtensionDataFileInfo,
  WorldExtensionDecision, WorldExtensionDryRunInput, WorldExtensionDryRunResult,
  WorldExtensionHookName, WorldExtensionKvEntry, WorldExtensionMode,
  WorldExtensionPackageFileInfo, WorldExtensionPackageKind, WorldExtensionRecord,
  WorldExtensionReplyFile, WorldExtensionRevisionRecord, WorldExtensionRevisionSource,
  WorldExtensionRuntimeLogEntry, WorldExtensionRuntimeLogStats, WorldExtensionScopeInfo,
  WorldExtensionScopePolicy, WorldExtensionSessionRunResult, WorldExtensionTemplateInfo,
  WorldExtensionVersionBump, WorldOutboxReceipt, WorldPlatform, WorldRegisteredCommandInfo,
} from "../shared/vocabulary.js";
import { sha256Text } from "./filter-source.js";
import { WorldCommandRegistry } from "./command-registry.js";
import {
  applyExtensionWriteApproval, dispatchMatchedExtensionCommand, hydrateActiveExtensions,
  invokeExtensionWithGuard, matchesExtensionScope, normalizeScopePolicy, readExtensionSourceText,
} from "./extension-governance.js";
import {
  DEFAULT_EXTENSION_CIRCUIT_BREAKER_THRESHOLD, ExtensionCircuitBreaker,
  WorldExtensionHost, type ExtensionInvokeResult,
} from "./extension-host.js";
import { RestrictedExtensionHost, type WorldExtensionHostLike } from "./extension-restricted-host.js";
import { WorldExtensionScheduler, type ExtensionScheduleTickMeta } from "./extension-scheduler.js";
import type { RemotePlatformAttachmentDownloader } from "./extension-interactive-helpers.js";
import {
  buildExtensionHostCallbacks, collectExtensionScopes, listExtensionDataFiles,
  listPackageSourceFiles, readExtensionDataFile, readPackageSourceFile,
  removeExtensionFromDisk, resolveDataFileDownload, resolveExtensionDataDir,
  resolveMergedConfig, resolveReplyFilesToAttachments, syncDiscoveredDiskExtensions,
  validateExtPackageName, writeDirectoryPackageFiles, writePackageSourceFile,
  type DataFileDownloadInfo,
} from "./extension-packages.js";
import {
  bumpDirectoryPackageManifestVersion,
  bumpSemver,
  bumpSingleFileSourceVersion,
  collectPackageSnapshotFiles,
  computePackageSnapshotSha256,
  writeRevisionSnapshotToDisk,
} from "./extension-revisions.js";
import {
  commitLoadedExtensionRecord, executeDryRunExtension,
  executeReloadExtension, executeRollbackExtension, executeSaveExtensionSource,
  handleExtensionCircuitBreakerFailure, MAX_RUNTIME_LOGS_PER_EXT, resolveSafeExtensionPath,
  runBeforeSendStage, runOrderedEventStage, sortExtensionsByPriority,
  validateExtensionSyntax, WORLD_EXTENSIONS_DIRNAME,
} from "./extension-storage.js";
import { listExtensionTemplates, renderExtensionTemplate } from "./extension-templates.js";
import { WorldControllerError, type ActivityRecordInput, type WorldProactiveSendAttachment } from "./runtime-bridge.js";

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

interface ExtensionSaveMeta {
  name: string;
  scopeKey?: string;
  title?: string;
  description?: string;
  mode?: WorldExtensionMode;
  enabled?: boolean;
  note?: string;
  bumpVersion?: WorldExtensionVersionBump;
}

export interface SaveDirectoryPackageInput extends ExtensionSaveMeta {
  manifest?: Record<string, unknown>;
  entrySource: string;
  skillMd?: string;
  files?: Record<string, string>;
  source?: WorldExtensionRevisionSource;
}

export interface SaveExtensionSourceInput extends ExtensionSaveMeta {
  sourceCode: string;
  source?: WorldExtensionRevisionSource;
}

export interface ScaffoldExtensionInput extends ExtensionSaveMeta {
  templateId?: string;
}

export interface ReadExtensionSourceResult { extension: WorldExtensionRecord; sourceCode: string; sha256: string; }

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
  private readonly scheduler: WorldExtensionScheduler<ExtensionInvokeResult>;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly pendingObserveTasks = new Set<Promise<void>>();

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
          await this.scheduler.handleScheduleTick(extName, scheduleId, scopeKey, meta);
        },
      }),
    };
    this.host = new WorldExtensionHost(hostOpts);
    this.restrictedHost = new RestrictedExtensionHost(hostOpts);
    this.scheduler = new WorldExtensionScheduler<ExtensionInvokeResult>({
      worldState: deps.worldState,
      now: this.now,
      log: this.log,
      requireExtension: (name) => this.requireExtension(name),
      invokeSchedule: (ext, scopeKey, payload) => this.invokeWithCircuitBreaker(ext, "onSchedule", scopeKey, payload),
      syncHostSchedules: (exts) => this.host.syncSchedules(exts),
      clearHostSchedules: () => this.host.clearSchedules(),
    });
  }

  getCommandRegistry(): WorldCommandRegistry { return this.commandRegistry; }
  getHost(): WorldExtensionHost { return this.host; }
  getRestrictedHost(): RestrictedExtensionHost { return this.restrictedHost; }
  getScheduler(): WorldExtensionScheduler<ExtensionInvokeResult> { return this.scheduler; }
  getHostForMode(mode: WorldExtensionMode): WorldExtensionHostLike { return mode === "restricted" ? this.restrictedHost : this.host; }
  getHostForExtension(ext: Pick<WorldExtensionRecord, "mode">): WorldExtensionHostLike { return this.getHostForMode(ext.mode); }
  getWorkerPid(): number | null { return this.host.getWorkerPid() ?? this.restrictedHost.getWorkerPid(); }
  getStandardWorkerPid(): number | null { return this.host.getWorkerPid(); }
  getRestrictedWorkerPid(): number | null { return this.restrictedHost.getWorkerPid(); }
  listTemplates(): WorldExtensionTemplateInfo[] { return listExtensionTemplates(); }
  listExtensions(filter?: { enabled?: boolean; scopeKey?: string }): WorldExtensionRecord[] { return this.deps.worldState.listExtensions(filter); }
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
    await hydrateActiveExtensions({
      worldState: this.deps.worldState,
      extensions: all,
      loadExtension: (ext) => this.getHostForMode(ext.mode).loadExtension(ext.name, ext.filePath),
    });
    this.syncRuntimeRegistries();
    await this.scheduler.runStartupCatchUp(this.deps.worldState.listExtensions({ enabled: true }));
  }

  private syncRuntimeRegistries(): void {
    const all = this.deps.worldState.listExtensions();
    this.commandRegistry.syncFromExtensions(all);
    this.scheduler.syncSchedules(all);
  }

  /** Syntax-checks, saves atomically, hot-loads in worker, records revision, and syncs registries. */
  async saveExtensionSource(
    input: SaveExtensionSourceInput,
  ): Promise<{ extension: WorldExtensionRecord; revision: WorldExtensionRevisionRecord }> {
    const baseName = input.name.trim().replace(/\.mjs$/i, "");
    const existing = baseName ? this.deps.worldState.findExtension(baseName) : null;
    const effectiveSource =
      input.bumpVersion
        ? bumpSingleFileSourceVersion(input.sourceCode, existing?.manifest.version, input.bumpVersion).sourceCode
        : input.sourceCode;
    const targetMode: WorldExtensionMode = input.mode ?? existing?.mode ?? "standard";
    const saved = await executeSaveExtensionSource({
      worldState: this.deps.worldState, host: this.getHostForMode(targetMode),
      circuitBreaker: this.circuitBreaker, extensionsDir: this.getExtensionsDir(),
      syncRegistries: () => this.syncRuntimeRegistries(),
      ...(this.deps.recordActivity ? { recordActivity: this.deps.recordActivity } : {}),
      input: { ...input, sourceCode: effectiveSource },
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
      name: input.name, sourceCode: rendered.sourceCode,
      ...(input.scopeKey ? { scopeKey: input.scopeKey } : {}),
      title: input.title ?? rendered.template.title,
      description: input.description ?? rendered.template.description,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      note: input.note ?? `template:${rendered.template.id}`, source: "template",
    });
    return { ...saved, template: rendered.template };
  }

  readExtensionSource(name: string): ReadExtensionSourceResult {
    const extension = this.requireExtension(name);
    const sourceCode = readExtensionSourceText(this.deps.worldState, extension);
    return { extension, sourceCode, sha256: sha256Text(sourceCode) };
  }

  async rollbackExtension(
    name: string,
    revisionNumber: number,
  ): Promise<{ extension: WorldExtensionRecord; revision: WorldExtensionRevisionRecord }> {
    const ext = this.requireExtension(name);
    return await executeRollbackExtension({
      worldState: this.deps.worldState, host: this.getHostForMode(ext.mode),
      circuitBreaker: this.circuitBreaker, extensionsDir: this.getExtensionsDir(),
      ext, revisionNumber,
      restoreSnapshot: (targetRev, filePath) =>
        writeRevisionSnapshotToDisk({
          extensionsDir: this.getExtensionsDir(),
          filePath,
          ...(ext.packageKind === "directory" && ext.packageDir ? { packageDir: ext.packageDir } : {}),
          sourceCode: targetRev.sourceCode,
          ...(targetRev.files ? { files: targetRev.files } : {}),
        }),
      syncRegistries: () => this.syncRuntimeRegistries(),
      ...(this.deps.recordActivity ? { recordActivity: this.deps.recordActivity } : {}),
    });
  }

  /** Saves a Level 2 layered directory package (`manifest.json` + `index.mjs` + optional `SKILL.md` & `lib/*`). */
  async saveDirectoryPackage(
    input: SaveDirectoryPackageInput,
  ): Promise<{ extension: WorldExtensionRecord; revision: WorldExtensionRevisionRecord }> {
    const existingPre = this.deps.worldState.findExtension(validateExtPackageName(input.name));
    const mergedManifest: Record<string, unknown> | undefined = input.bumpVersion
      ? {
          ...(input.manifest ?? {}),
          version: bumpSemver(
            typeof input.manifest?.version === "string"
              ? input.manifest.version
              : existingPre?.manifest.version,
            input.bumpVersion,
          ),
        }
      : input.manifest;
    const { safeName, entryPath, packageDir } = writeDirectoryPackageFiles({
      extensionsDir: this.getExtensionsDir(), name: input.name, entrySource: input.entrySource,
      ...(mergedManifest ? { manifest: mergedManifest } : {}),
      ...(input.skillMd !== undefined ? { skillMd: input.skillMd } : {}),
      ...(input.files ? { files: input.files } : {}),
    });
    const existing = this.deps.worldState.findExtension(safeName);
    const targetMode: WorldExtensionMode = input.mode ?? existing?.mode ?? "standard";
    const targetHost = this.getHostForMode(targetMode);
    if (existing && targetHost.getWorkerPid() !== null) await targetHost.restartWorker();
    const loaded = await targetHost.loadExtension(safeName, entryPath);
    const snapshotFiles = collectPackageSnapshotFiles(packageDir);
    const snapshotSha = computePackageSnapshotSha256(snapshotFiles, input.entrySource);
    const saved = await commitLoadedExtensionRecord({
      worldState: this.deps.worldState, host: targetHost, circuitBreaker: this.circuitBreaker,
      syncRegistries: () => this.syncRuntimeRegistries(), safeName, filePath: entryPath,
      sourceCode: input.entrySource, contentSha256: snapshotSha, files: snapshotFiles,
      manifest: loaded.manifest, packageKind: "directory", existing,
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
    opts?: { note?: string; source?: WorldExtensionRevisionSource; bumpVersion?: WorldExtensionVersionBump },
  ): Promise<{
    extension: WorldExtensionRecord;
    file: { relPath: string; size: number; updatedAt: string };
    revision: WorldExtensionRevisionRecord;
  }> {
    const ext = this.requireExtension(name);
    if (ext.packageKind !== "directory" || !ext.packageDir) {
      throw new WorldControllerError(400, "not_directory_package", `扩展「${ext.name}」为单文件扩展，不支持目录包文件写入。`);
    }
    const written = writePackageSourceFile(this.getExtensionsDir(), ext.packageDir, relPath, content);
    if (opts?.bumpVersion && written.relPath !== "manifest.json") {
      bumpDirectoryPackageManifestVersion(this.getExtensionsDir(), ext.packageDir, opts.bumpVersion);
    }
    const note = opts?.note?.trim() || `更新 ${written.relPath}`;
    const source = opts?.source ?? "local";
    const needsReload =
      written.relPath === "manifest.json" ||
      written.relPath.endsWith(".mjs") ||
      written.relPath.endsWith(".js") ||
      Boolean(opts?.bumpVersion);
    if (needsReload) {
      const updated = await this.reloadExtension(ext.name, { note, source });
      const activeRev =
        this.deps.worldState.getActiveExtensionRevision(updated.name) ??
        this.deps.worldState.listExtensionRevisions(updated.name, 1)[0]!;
      return {
        extension: updated,
        file: { relPath: written.relPath, size: written.size, updatedAt: written.updatedAt },
        revision: activeRev,
      };
    }
    // Non-code assets (`templates/*`, `SKILL.md`) still record a full-package revision snapshot!
    const snapshotFiles = collectPackageSnapshotFiles(ext.packageDir);
    const entrySource = readExtensionSourceText(this.deps.worldState, ext);
    const snapshotSha = computePackageSnapshotSha256(snapshotFiles, entrySource);
    const revision = this.deps.worldState.recordExtensionRevision({
      extName: ext.name,
      contentSha256: snapshotSha,
      sourceCode: entrySource,
      ...(ext.manifest.version ? { version: ext.manifest.version } : {}),
      files: snapshotFiles,
      note,
      source,
      status: "active",
    });
    const updated = this.deps.worldState.patchExtension(ext.name, {
      activeRevision: revision.revision,
    })!;
    return {
      extension: updated,
      file: { relPath: written.relPath, size: written.size, updatedAt: written.updatedAt },
      revision,
    };
  }

  getExtensionConfig(name: string, scopeKey?: string): Record<string, unknown> {
    const ext = this.deps.worldState.findExtension(name.trim());
    return ext ? resolveMergedConfig(this.deps.worldState, ext, scopeKey) : {};
  }

  patchExtensionConfig(name: string, patch: Record<string, unknown>, scopeKey = "*"): Record<string, unknown> {
    const ext = this.requireExtension(name);
    const scope = scopeKey.trim() || "*";
    const next: Record<string, unknown> = { ...this.deps.worldState.getExtensionConfig(ext.name, scope), ...patch };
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

  async reloadExtension(
    name: string,
    opts?: { note?: string; source?: WorldExtensionRevisionSource; bumpVersion?: WorldExtensionVersionBump },
  ): Promise<WorldExtensionRecord> {
    const ext = this.requireExtension(name);
    if (opts?.bumpVersion && ext.packageKind === "directory" && ext.packageDir) {
      bumpDirectoryPackageManifestVersion(this.getExtensionsDir(), ext.packageDir, opts.bumpVersion);
    }
    const { extension, sourceCode, sha256: entrySha } = this.readExtensionSource(name);
    const snapshotFiles =
      extension.packageKind === "directory" && extension.packageDir
        ? collectPackageSnapshotFiles(extension.packageDir)
        : undefined;
    const effectiveSha = snapshotFiles
      ? computePackageSnapshotSha256(snapshotFiles, sourceCode)
      : entrySha;
    return await executeReloadExtension({
      worldState: this.deps.worldState, host: this.getHostForMode(extension.mode),
      circuitBreaker: this.circuitBreaker, extensionsDir: this.getExtensionsDir(),
      extension, sourceCode, sha256: effectiveSha,
      ...(snapshotFiles ? { files: snapshotFiles } : {}),
      ...(opts?.note ? { note: opts.note } : {}),
      ...(opts?.source ? { source: opts.source } : {}),
      syncRegistries: () => this.syncRuntimeRegistries(),
    });
  }

  async toggleExtension(name: string, enabled: boolean): Promise<WorldExtensionRecord> {
    const ext = this.requireExtension(name);
    const targetHost = this.getHostForMode(ext.mode);
    const manifest = enabled ? (await targetHost.loadExtension(ext.name, ext.filePath)).manifest : ext.manifest;
    if (!enabled) await targetHost.unloadExtension(ext.name);
    const updated = this.deps.worldState.patchExtension(ext.name, {
      enabled, status: enabled ? "active" : "disabled", consecutiveFailures: 0, manifest, lastError: null,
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
      kind: "extension", status: "ok",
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
      kind: "extension", status: "ok",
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
    if (deleted) this.deps.recordActivity?.({ kind: "extension", status: "ok", summary: `已删除扩展「${ext.title}」（${ext.name}）` });
    return deleted;
  }

  /** Zero-side-effect dry-run sandbox for an extension (never sends externally or mutates KV). */
  async dryRunExtension(name: string, input: WorldExtensionDryRunInput = {}): Promise<WorldExtensionDryRunResult> {
    const ext = this.requireExtension(name);
    return await executeDryRunExtension({
      host: this.getHostForMode(ext.mode), commandRegistry: this.commandRegistry, nowMs: this.now(), ext, input,
    });
  }

  async handleScheduleTick(extName: string, scheduleId: string, scopeKey: string, meta?: ExtensionScheduleTickMeta): Promise<void> {
    await this.scheduler.handleScheduleTick(extName, scheduleId, scopeKey, meta);
  }

  async triggerScheduleNow(extName: string, scheduleId: string, scopeKey?: string, meta?: ExtensionScheduleTickMeta): Promise<ExtensionInvokeResult> {
    return await this.scheduler.triggerScheduleNow(extName, scheduleId, scopeKey, meta);
  }

  // ---- 6-Stage Extension Dispatchers ----

  /** Stage 1-2 (Pre-Gate): waitNextMessage -> extension command -> onEvent. Runs before mention/discover gates. */
  async dispatchPreGateEvent(event: WorldEvent): Promise<ExtensionPreGateDispatchResult> {
    if (this.host.tryConsumeWaiter(event) || this.restrictedHost.tryConsumeWaiter(event)) {
      return { handled: true, waiterConsumed: true, decision: { action: "drop", reason: "extension_waiter_consumed" } };
    }
    const resolved = event.text ? this.commandRegistry.resolveCommand(event.text, event.scopeKey) : null;
    if (resolved?.kind === "builtin") return { handled: false, isBuiltinCommand: true, decision: { action: "next" } };

    if (resolved?.kind === "extension" && resolved.spec.extensionName) {
      const cmdResult = await dispatchMatchedExtensionCommand({
        worldState: this.deps.worldState, event, spec: resolved.spec, call: resolved.call,
        checkPermission: (spec, chatKind, isTrustedOwner) => this.commandRegistry.checkPermission(spec, chatKind, isTrustedOwner),
        invoke: (ext, payload) => this.invokeWithCircuitBreaker(ext, "onCommand", event.scopeKey, payload),
      });
      if (cmdResult) return cmdResult;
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
    for (const ext of this.getActiveHookExtensions("onAfterSend", receipt.scopeKey)) {
      await this.invokeWithCircuitBreaker(ext, "onAfterSend", receipt.scopeKey, receipt).catch(() => {});
    }
  }

  /** Executes an approved `extension_write` local approval request safely. */
  async executeExtensionWriteApproval(approval: WorldApprovalRecord): Promise<WorldApprovalEffect> {
    return await applyExtensionWriteApproval(approval, {
      saveSource: (input) => this.saveExtensionSource(input),
      writePackageFile: (name, relPath, content, opts) => this.writePackageFile(name, relPath, content, opts),
      saveDirectoryPackage: (input) => this.saveDirectoryPackage(input),
      setScopePolicy: (name, policy) => this.setExtensionScopePolicy(name, policy),
    });
  }

  private getActiveHookExtensions(hook: WorldExtensionHookName, scopeKey: string): WorldExtensionRecord[] {
    const active = this.deps.worldState.listExtensions({ enabled: true }).filter(
      (ext) =>
        ext.status !== "tripped" && ext.status !== "disabled" &&
        ext.manifest.hooks.includes(hook) && matchesExtensionScope(ext, scopeKey),
    );
    return sortExtensionsByPriority(active);
  }

  private trackObserveTask(task: Promise<void>): void {
    this.pendingObserveTasks.add(task);
    void task.finally(() => {
      this.pendingObserveTasks.delete(task);
    });
  }

  /** Waits for all background `observe: true` extension tasks currently in flight to settle. */
  async flushObserveTasks(): Promise<void> {
    while (this.pendingObserveTasks.size > 0) {
      await Promise.allSettled([...this.pendingObserveTasks]);
    }
  }

  private async runOrderedHookStage(hook: "onEvent" | "onBeforeAgent", baseEvent: WorldEvent): Promise<ExtensionStageDispatchResult> {
    return await runOrderedEventStage({
      hook, candidates: this.getActiveHookExtensions(hook, baseEvent.scopeKey), baseEvent,
      invoke: (ext, h, sk, p) => this.invokeWithCircuitBreaker(ext, h, sk, p), log: this.log,
      trackBackgroundTask: (task) => this.trackObserveTask(task),
    });
  }

  private async invokeWithCircuitBreaker(
    ext: WorldExtensionRecord, hook: WorldExtensionHookName, scopeKey: string, payload: unknown,
  ): Promise<ExtensionInvokeResult> {
    const targetHost = this.getHostForMode(ext.mode);
    return await invokeExtensionWithGuard({
      worldState: this.deps.worldState, ext, hook, scopeKey, now: this.now,
      invoke: () => targetHost.invoke({ name: ext.name, hook, payload, mode: ext.mode, scopeKey, filePath: ext.filePath }),
      onSuccess: () => this.circuitBreaker.recordSuccess(ext.name),
      onFailure: async (errMsg) => {
        await handleExtensionCircuitBreakerFailure({
          worldState: this.deps.worldState, host: targetHost, circuitBreaker: this.circuitBreaker,
          syncRegistries: () => this.syncRuntimeRegistries(), recordActivity: this.deps.recordActivity,
          log: this.log, ext, hook, errMsg,
        });
      },
    });
  }

  private requireExtension(name: string): WorldExtensionRecord {
    const trimmed = name.trim();
    const ext = this.deps.worldState.findExtension(trimmed);
    if (!ext) throw new WorldControllerError(404, "extension_not_found", `未找到名为「${trimmed}」的扩展插件。`);
    return ext;
  }

  /** Stops both worker processes, clears schedules/waiters, and cleans up owned temp dirs. */
  dispose(): void {
    this.scheduler.clearSchedules();
    this.host.stop();
    this.restrictedHost.stop();
    if (this.ownedTempRoot) {
      const dir = this.ownedTempRoot;
      this.ownedTempRoot = null;
      this.resolvedExtensionsDir = null;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore transient Windows file lock */ }
    }
  }

  async stopAsync(): Promise<void> {
    await this.flushObserveTasks();
    await Promise.all([this.host.stopAsync(), this.restrictedHost.stopAsync()]);
    this.dispose();
  }
}
