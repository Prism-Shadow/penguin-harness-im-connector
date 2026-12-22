/**
 * World Extension Manager — Lifecycle, Safe Disk Persistence, Hot Reload,
 * Isolated KV, Revisions, 3-Strike Auto-Rollback & 6-Stage Dispatch (C3).
 *
 * Strict DAG: imports ONLY `node:*`, `../shared/vocabulary.js`, `../storage/index.js`,
 * `./hook-filters.js`, `./filter-source.js`, `./command-registry.js`,
 * `./extension-host.js`, `./extension-storage.js`, `./extension-templates.js`,
 * and `./runtime-bridge.js`.
 */
import { randomUUID } from "node:crypto";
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
  WorldExtensionScopeInfo,
  WorldExtensionSessionRunResult,
  WorldExtensionTemplateInfo,
  WorldOutboxReceipt,
  WorldPlatform,
  WorldRegisteredCommandInfo,
} from "../shared/vocabulary.js";
import { matchesFilterScope } from "./hook-filters.js";
import { atomicWriteScriptFile, sha256Text } from "./filter-source.js";
import { WorldCommandRegistry } from "./command-registry.js";
import {
  DEFAULT_EXTENSION_CIRCUIT_BREAKER_THRESHOLD,
  ExtensionCircuitBreaker,
  WorldExtensionHost,
  type ExtensionInvokeResult,
} from "./extension-host.js";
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
  appendExtensionRuntimeLog,
  applyExtensionWriteApproval,
  executeDryRunExtension,
  executeRollbackExtension,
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
  }) => Promise<WorldExtensionSessionRunResult>;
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
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly runtimeLogs = new Map<string, WorldExtensionRuntimeLogEntry[]>();

  private resolvedExtensionsDir: string | null = null;
  private ownedTempRoot: string | null = null;

  constructor(private readonly deps: WorldExtensionManagerDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.log = deps.log ?? (() => {});
    this.circuitBreaker = new ExtensionCircuitBreaker(
      deps.circuitBreakerThreshold ?? DEFAULT_EXTENSION_CIRCUIT_BREAKER_THRESHOLD,
    );
    this.host = new WorldExtensionHost({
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
        onScheduleTick: async (extName, scheduleId, scopeKey) => {
          await this.triggerScheduleNow(extName, scheduleId, scopeKey).catch((err) => {
            this.log(`[world:ext] scheduled run failed for ${extName}/${scheduleId}: ${err instanceof Error ? err.message : String(err)}`);
          });
        },
      }),
    });
  }

  getCommandRegistry(): WorldCommandRegistry { return this.commandRegistry; }
  getHost(): WorldExtensionHost { return this.host; }
  getWorkerPid(): number | null { return this.host.getWorkerPid(); }
  listTemplates(): WorldExtensionTemplateInfo[] { return listExtensionTemplates(); }
  listExtensions(filter?: { enabled?: boolean; scopeKey?: string }): WorldExtensionRecord[] {
    return this.deps.worldState.listExtensions(filter);
  }
  findExtension(name: string): WorldExtensionRecord | null { return this.deps.worldState.findExtension(name); }
  listCommands(scopeKey?: string): WorldRegisteredCommandInfo[] { return this.commandRegistry.listCommands(scopeKey); }
  formatHelpMessage(scopeKey: string): string { return this.commandRegistry.formatHelpMessage(scopeKey); }
  listRevisions(name: string, limit?: number): WorldExtensionRevisionRecord[] {
    return this.deps.worldState.listExtensionRevisions(name, limit);
  }
  listExtensionKv(name: string, opts?: { scopeKey?: string; prefix?: string; limit?: number }): WorldExtensionKvEntry[] {
    return this.deps.worldState.listExtensionKv(name, opts);
  }
  listExtensionLogs(name: string, limit = MAX_RUNTIME_LOGS_PER_EXT): WorldExtensionRuntimeLogEntry[] {
    const safeLimit = Math.max(1, Math.min(MAX_RUNTIME_LOGS_PER_EXT, Math.floor(limit)));
    return (this.runtimeLogs.get(name.trim()) ?? []).slice(0, safeLimit);
  }
  clearExtensionLogs(name: string): void {
    this.runtimeLogs.delete(name.trim());
  }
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
        const loaded = await this.host.loadExtension(ext.name, ext.filePath);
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
  }

  private syncRuntimeRegistries(): void {
    const all = this.deps.worldState.listExtensions();
    this.commandRegistry.syncFromExtensions(all);
    this.host.syncSchedules(all);
  }

  private async commitLoadedExtension(args: {
    safeName: string;
    filePath: string;
    sourceCode: string;
    manifest: WorldExtensionRecord["manifest"];
    packageKind: WorldExtensionPackageKind;
    existing: WorldExtensionRecord | null;
    scopeKey?: string;
    title?: string;
    description?: string;
    mode?: WorldExtensionMode;
    enabled?: boolean;
    note?: string;
    source?: WorldExtensionRevisionSource;
  }): Promise<{ extension: WorldExtensionRecord; revision: WorldExtensionRevisionRecord }> {
    const { safeName, filePath, sourceCode, manifest, packageKind, existing } = args;
    const enabled = args.enabled ?? existing?.enabled ?? true;
    const mode: WorldExtensionMode = args.mode ?? existing?.mode ?? "standard";
    const scopeKey = (args.scopeKey ?? existing?.scopeKey ?? "*").trim() || "*";
    const title = (args.title?.trim() || manifest.title || existing?.title || safeName).trim();
    const description =
      args.description !== undefined ? args.description : manifest.description || existing?.description || "";
    const revision = this.deps.worldState.recordExtensionRevision({
      extName: safeName,
      contentSha256: sha256Text(sourceCode),
      sourceCode,
      note: args.note?.trim() || (existing ? "update" : "create"),
      source: args.source ?? "local",
      status: "active",
    });
    const extension = this.deps.worldState.upsertExtension({
      name: safeName,
      title,
      description,
      filePath,
      scopeKey,
      enabled,
      mode,
      status: enabled ? "active" : "disabled",
      consecutiveFailures: 0,
      activeRevision: revision.revision,
      manifest: { ...manifest, packageKind },
      packageKind,
      lastError: null,
    });
    this.circuitBreaker.reset(safeName);
    if (!enabled) await this.host.unloadExtension(safeName);
    this.syncRuntimeRegistries();
    return { extension, revision };
  }

  /** Syntax-checks, saves atomically, hot-loads in worker, records revision, and syncs registries. */
  async saveExtensionSource(
    input: SaveExtensionSourceInput,
  ): Promise<{ extension: WorldExtensionRecord; revision: WorldExtensionRevisionRecord }> {
    const { safeName, filePath } = this.resolveSafeExtensionPath(input.name);
    this.validateExtensionSyntax(input.sourceCode, `${safeName}.mjs`);

    const existing = this.deps.worldState.findExtension(safeName);
    const prevDiskContent = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteScriptFile(filePath, input.sourceCode);

    let loadedManifest: WorldExtensionRecord["manifest"];
    try {
      loadedManifest = (await this.host.loadExtension(safeName, filePath)).manifest;
    } catch (err) {
      try {
        if (prevDiskContent !== null) atomicWriteScriptFile(filePath, prevDiskContent);
        else if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {
        // best-effort disk restore
      }
      throw new WorldControllerError(
        400,
        "extension_load_failed",
        `扩展「${safeName}」加载校验失败，已放弃保存：${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const { extension, revision } = await this.commitLoadedExtension({
      safeName,
      filePath,
      sourceCode: input.sourceCode,
      manifest: loadedManifest,
      packageKind: "single_file",
      existing,
      ...(input.scopeKey !== undefined ? { scopeKey: input.scopeKey } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
    });

    this.deps.recordActivity?.({
      kind: "extension",
      status: "ok",
      ...(extension.scopeKey !== "*" ? { scopeKey: extension.scopeKey } : {}),
      summary: `已保存并热加载扩展「${extension.title}」（${safeName} rev #${revision.revision}）`,
      detail: `hooks=${loadedManifest.hooks.join(",") || "none"}; commands=${(loadedManifest.commands ?? []).map((c) => "/" + c.name).join(",") || "none"}`,
    });
    return { extension, revision };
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
    return await executeRollbackExtension({
      worldState: this.deps.worldState,
      host: this.host,
      circuitBreaker: this.circuitBreaker,
      extensionsDir: this.getExtensionsDir(),
      ext: this.requireExtension(name),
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
    if (existing && this.host.getWorkerPid() !== null) await this.host.restartWorker();
    const loaded = await this.host.loadExtension(safeName, entryPath);
    return await this.commitLoadedExtension({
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
    const isDir = extension.packageKind === "directory" && Boolean(extension.packageDir);
    const filePath = isDir ? extension.filePath : this.resolveSafeExtensionPath(extension.name).filePath;
    this.validateExtensionSyntax(sourceCode, path.basename(filePath));
    if (isDir) await this.host.restartWorker();
    const loaded = await this.host.loadExtension(extension.name, filePath);

    const activeRev = this.deps.worldState.getActiveExtensionRevision(extension.name);
    let revNum = extension.activeRevision;
    if (!activeRev || activeRev.contentSha256 !== sha256) {
      revNum = this.deps.worldState.recordExtensionRevision({
        extName: extension.name,
        contentSha256: sha256,
        sourceCode,
        note: "reload",
        source: "local",
        status: "active",
      }).revision;
    }

    const updated = this.deps.worldState.patchExtension(extension.name, {
      filePath,
      title: loaded.manifest.title || extension.title,
      description: loaded.manifest.description || extension.description,
      activeRevision: revNum,
      status: extension.enabled ? "active" : "disabled",
      consecutiveFailures: 0,
      manifest: loaded.manifest,
      packageKind: isDir ? "directory" : "single_file",
      lastError: null,
    })!;
    this.circuitBreaker.reset(extension.name);
    if (!updated.enabled) await this.host.unloadExtension(extension.name);
    this.syncRuntimeRegistries();
    return updated;
  }

  async toggleExtension(name: string, enabled: boolean): Promise<WorldExtensionRecord> {
    const ext = this.requireExtension(name);
    let manifest = ext.manifest;
    if (enabled) manifest = (await this.host.loadExtension(ext.name, ext.filePath)).manifest;
    else await this.host.unloadExtension(ext.name);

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
    this.deps.recordActivity?.({
      kind: "extension",
      status: "ok",
      summary: `扩展「${updated.title}」运行模式已切换为 ${normalized === "restricted" ? "受限（禁止外网）" : "标准"}`,
    });
    return updated;
  }

  async deleteExtension(name: string): Promise<boolean> {
    const ext = this.deps.worldState.findExtension(name.trim());
    if (!ext) return false;
    await this.host.unloadExtension(ext.name);
    this.circuitBreaker.reset(ext.name);
    this.runtimeLogs.delete(ext.name);
    const deleted = this.deps.worldState.deleteExtension(ext.name);
    removeExtensionFromDisk(this.getExtensionsDir(), ext);
    this.syncRuntimeRegistries();
    if (deleted) {
      this.deps.recordActivity?.({ kind: "extension", status: "ok", summary: `已删除扩展「${ext.title}」（${ext.name}）` });
    }
    return deleted;
  }

  /** Zero-side-effect dry-run sandbox for an extension (never sends externally or mutates KV). */
  async dryRunExtension(name: string, input: WorldExtensionDryRunInput = {}): Promise<WorldExtensionDryRunResult> {
    return await executeDryRunExtension({
      host: this.host,
      commandRegistry: this.commandRegistry,
      nowMs: this.now(),
      ext: this.requireExtension(name),
      input,
    });
  }

  async triggerScheduleNow(extName: string, scheduleId: string, scopeKey?: string): Promise<ExtensionInvokeResult> {
    const ext = this.requireExtension(extName);
    const targetScope = scopeKey?.trim() || ext.scopeKey || "*";
    return await this.invokeWithCircuitBreaker(ext, "onSchedule", targetScope, {
      id: scheduleId,
      scheduleId,
      scopeKey: targetScope,
      triggeredAt: new Date(this.now()).toISOString(),
    });
  }

  // ---- 6-Stage Extension Dispatchers ----

  /** Stage 1-2 (Pre-Gate): waitNextMessage -> extension command -> onEvent. Runs before mention/discover gates. */
  async dispatchPreGateEvent(event: WorldEvent): Promise<ExtensionPreGateDispatchResult> {
    if (this.host.tryConsumeWaiter(event)) {
      return { handled: true, waiterConsumed: true, decision: { action: "drop", reason: "extension_waiter_consumed" } };
    }

    const resolved = event.text ? this.commandRegistry.resolveCommand(event.text, event.scopeKey) : null;
    if (resolved?.kind === "builtin") {
      return { handled: false, isBuiltinCommand: true, decision: { action: "next" } };
    }

    if (resolved?.kind === "extension" && resolved.spec.extensionName) {
      const ext = this.deps.worldState.findExtension(resolved.spec.extensionName);
      if (ext && ext.enabled && ext.status !== "tripped" && ext.status !== "disabled") {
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
          matchesFilterScope(ext.scopeKey, scopeKey),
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
    try {
      const res = await this.host.invoke({
        name: ext.name,
        hook,
        payload,
        mode: ext.mode,
        scopeKey,
        filePath: ext.filePath,
      });
      this.circuitBreaker.recordSuccess(ext.name);
      const detail =
        res.repliedText?.slice(0, 140) ||
        res.handoffPrompt?.slice(0, 140) ||
        ("reason" in res.decision && typeof res.decision.reason === "string" ? res.decision.reason.slice(0, 140) : undefined);
      appendExtensionRuntimeLog(this.runtimeLogs, {
        id: `extlog_${this.now().toString(36)}_${randomUUID().slice(0, 6)}`,
        extName: ext.name,
        hook,
        scopeKey,
        action: res.decision.action,
        durationMs: res.durationMs,
        ok: true,
        timestamp: new Date(this.now()).toISOString(),
        ...(res.logs.length > 0 ? { logs: [...res.logs] } : {}),
        ...(detail ? { detail } : {}),
      });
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
      appendExtensionRuntimeLog(this.runtimeLogs, {
        id: `extlog_${this.now().toString(36)}_${randomUUID().slice(0, 6)}`,
        extName: ext.name,
        hook,
        scopeKey,
        action: "error",
        durationMs: Math.max(0, Date.now() - startedAt),
        ok: false,
        timestamp: new Date(this.now()).toISOString(),
        error: errMsg.slice(0, 500),
      });
      await handleExtensionCircuitBreakerFailure({
        worldState: this.deps.worldState,
        host: this.host,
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

  /** Stops the persistent worker process, clears schedules/waiters, and cleans up owned temp dirs. */
  dispose(): void {
    this.host.stop();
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
}
