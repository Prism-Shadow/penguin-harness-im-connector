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
  WorldExtensionDecision,
  WorldExtensionDryRunInput,
  WorldExtensionDryRunResult,
  WorldExtensionHookName,
  WorldExtensionKvEntry,
  WorldExtensionMode,
  WorldExtensionRecord,
  WorldExtensionRevisionRecord,
  WorldExtensionRevisionSource,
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
  buildDryRunContext,
  handleExtensionCircuitBreakerFailure,
  resolveSafeExtensionPath,
  validateExtensionSyntax,
  WORLD_EXTENSIONS_DIRNAME,
} from "./extension-storage.js";
import { listExtensionTemplates, renderExtensionTemplate } from "./extension-templates.js";
import { WorldControllerError, type ActivityRecordInput } from "./runtime-bridge.js";

export interface WorldExtensionManagerDeps {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  dataRoot?: string;
  now?: () => number;
  log?: (line: string) => void;
  recordActivity?: (input: ActivityRecordInput) => void;
  sendProactive?: (scopeKey: string, text: string, opts?: { markdown?: boolean }) => Promise<unknown>;
  isTrustedController?: (platform: WorldPlatform, botId: string, senderId?: string) => boolean;
  invokeTimeoutMs?: number;
  circuitBreakerThreshold?: number;
  minScheduleIntervalMs?: number;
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
      callbacks: {
        kvGet: (extName, scopeKey, key) => this.deps.worldState.getExtensionKv(extName, scopeKey, key),
        kvSet: (extName, scopeKey, key, value) => this.deps.worldState.setExtensionKv(extName, scopeKey, key, value),
        kvDel: (extName, scopeKey, key) => this.deps.worldState.deleteExtensionKv(extName, scopeKey, key),
        kvList: (extName, scopeKey, prefix) =>
          this.deps.worldState.listExtensionKv(extName, { scopeKey, ...(prefix ? { prefix } : {}) }),
        readHistory: (_extName, scopeKey, opts) => {
          const limit =
            typeof opts?.limit === "number" && Number.isFinite(opts.limit)
              ? Math.max(1, Math.min(200, Math.floor(opts.limit)))
              : 20;
          return this.deps.messagingHistory.query(scopeKey, { limit });
        },
        send: async (_extName, scopeKey, text, opts) => {
          if (!this.deps.sendProactive) return { ok: false, reason: "proactive_send_unavailable" };
          const markdown = typeof opts?.markdown === "boolean" ? opts.markdown : undefined;
          return await this.deps.sendProactive(scopeKey, text, { ...(markdown !== undefined ? { markdown } : {}) });
        },
        onLog: (extName, level, message) => {
          this.log(`[world:ext:${extName ?? "worker"}:${level}] ${message}`);
        },
        onScheduleTick: async (extName, scheduleId, scopeKey) => {
          await this.triggerScheduleNow(extName, scheduleId, scopeKey).catch((err) => {
            this.log(`[world:ext] scheduled run failed for ${extName}/${scheduleId}: ${err instanceof Error ? err.message : String(err)}`);
          });
        },
      },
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

  /** Hydrates existing persisted extensions on startup (lazy: does NOT spawn worker if none active). */
  async hydrateExtensions(): Promise<void> {
    const all = this.deps.worldState.listExtensions();
    this.commandRegistry.syncFromExtensions(all);
    const active = all.filter((e) => e.enabled && e.status !== "tripped" && e.status !== "disabled");
    for (const ext of active) {
      if (!ext.filePath || !fs.existsSync(ext.filePath)) continue;
      try {
        const loaded = await this.host.loadExtension(ext.name, ext.filePath);
        this.deps.worldState.patchExtension(ext.name, { manifest: loaded.manifest, status: "active", lastError: null });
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

    const enabled = input.enabled ?? existing?.enabled ?? true;
    const mode: WorldExtensionMode = input.mode ?? existing?.mode ?? "standard";
    const scopeKey = (input.scopeKey ?? existing?.scopeKey ?? "*").trim() || "*";
    const title = (input.title?.trim() || loadedManifest.title || existing?.title || safeName).trim();
    const description =
      input.description !== undefined ? input.description : loadedManifest.description || existing?.description || "";

    const revision = this.deps.worldState.recordExtensionRevision({
      extName: safeName,
      contentSha256: sha256Text(input.sourceCode),
      sourceCode: input.sourceCode,
      note: input.note?.trim() || (existing ? "update" : "create"),
      source: input.source ?? "local",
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
      manifest: loadedManifest,
      lastError: null,
    });

    this.circuitBreaker.reset(safeName);
    if (!enabled) await this.host.unloadExtension(safeName);
    this.syncRuntimeRegistries();

    this.deps.recordActivity?.({
      kind: "extension",
      status: "ok",
      ...(scopeKey !== "*" ? { scopeKey } : {}),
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
    const ext = this.requireExtension(name);
    const targetRev = this.deps.worldState.getExtensionRevision(ext.name, revisionNumber);
    if (!targetRev) {
      throw new WorldControllerError(404, "extension_revision_not_found", `未找到扩展「${ext.name}」的历史版本 rev #${revisionNumber}。`);
    }
    const { filePath } = this.resolveSafeExtensionPath(ext.name);
    this.validateExtensionSyntax(targetRev.sourceCode, `${ext.name}.mjs`);
    atomicWriteScriptFile(filePath, targetRev.sourceCode);
    const loaded = await this.host.loadExtension(ext.name, filePath);

    const marked = this.deps.worldState.markExtensionRevisionStatus(ext.name, targetRev.revision, "active") ?? targetRev;
    const updated = this.deps.worldState.patchExtension(ext.name, {
      filePath,
      activeRevision: marked.revision,
      status: ext.enabled ? "active" : "disabled",
      consecutiveFailures: 0,
      manifest: loaded.manifest,
      lastError: null,
    })!;
    this.circuitBreaker.reset(ext.name);
    if (!updated.enabled) await this.host.unloadExtension(ext.name);
    this.syncRuntimeRegistries();

    this.deps.recordActivity?.({
      kind: "extension",
      status: "ok",
      ...(updated.scopeKey !== "*" ? { scopeKey: updated.scopeKey } : {}),
      summary: `已将扩展「${updated.title}」回滚至版本 rev #${marked.revision}`,
    });
    return { extension: updated, revision: marked };
  }

  async reloadExtension(name: string): Promise<WorldExtensionRecord> {
    const { extension, sourceCode, sha256 } = this.readExtensionSource(name);
    const { filePath } = this.resolveSafeExtensionPath(extension.name);
    this.validateExtensionSyntax(sourceCode, `${extension.name}.mjs`);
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
    const deleted = this.deps.worldState.deleteExtension(ext.name);
    try {
      const { filePath } = this.resolveSafeExtensionPath(ext.name);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // ignore safe cleanup error
    }
    this.syncRuntimeRegistries();
    if (deleted) {
      this.deps.recordActivity?.({ kind: "extension", status: "ok", summary: `已删除扩展「${ext.title}」（${ext.name}）` });
    }
    return deleted;
  }

  /** Zero-side-effect dry-run sandbox for an extension (never sends externally or mutates KV). */
  async dryRunExtension(name: string, input: WorldExtensionDryRunInput = {}): Promise<WorldExtensionDryRunResult> {
    const ext = this.requireExtension(name);
    const { scopeKey, hook, payload } = buildDryRunContext(ext, input, this.commandRegistry, this.now());
    try {
      const res = await this.host.dryRun({
        name: ext.name,
        hook,
        payload,
        mode: ext.mode,
        scopeKey,
        filePath: ext.filePath,
      });
      return {
        ok: true,
        extName: ext.name,
        hook,
        decision: res.decision,
        durationMs: res.durationMs,
        logs: res.logs,
        ...(res.repliedText !== undefined ? { repliedText: res.repliedText } : {}),
        ...(res.handoffPrompt !== undefined ? { handoffPrompt: res.handoffPrompt } : {}),
        sideEffects: false,
      };
    } catch (err) {
      return {
        ok: false,
        extName: ext.name,
        hook,
        decision: { action: "next" },
        durationMs: 0,
        logs: [],
        error: err instanceof Error ? err.message : String(err),
        sideEffects: false,
      };
    }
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
    const candidates = this.getActiveHookExtensions("onBeforeSend", payload.scopeKey);
    if (candidates.length === 0) return { action: "next" };

    let currentText = payload.text;
    let currentMarkdown = payload.markdown;
    let modified = false;
    let lastReason: string | undefined;

    for (const ext of candidates) {
      try {
        const res = await this.invokeWithCircuitBreaker(ext, "onBeforeSend", payload.scopeKey, {
          ...payload,
          text: currentText,
          markdown: currentMarkdown,
        });
        if (res.decision.action === "drop") {
          return { action: "drop", reason: res.decision.reason ?? `extension_before_send_drop:${ext.name}` };
        }
        if (res.decision.action === "modify") {
          currentText = res.decision.textOverride;
          if (res.decision.markdown !== undefined) currentMarkdown = res.decision.markdown;
          modified = true;
          if (res.decision.reason) lastReason = res.decision.reason;
        }
      } catch (err) {
        this.deps.recordActivity?.({
          kind: "extension",
          status: "warning",
          platform: payload.platform,
          scopeKey: payload.scopeKey,
          sessionId: payload.sessionId,
          summary: `扩展「${ext.title}」onBeforeSend 执行异常，已按 fail-closed 严格拦截外发`,
          detail: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
        return { action: "drop", reason: `extension_before_send_error:${ext.name}` };
      }
    }

    if (modified) {
      return {
        action: "modify",
        textOverride: currentText,
        markdown: currentMarkdown,
        ...(lastReason ? { reason: lastReason } : {}),
      };
    }
    return { action: "next" };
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
    const name = typeof approval.payload.name === "string" ? approval.payload.name.trim() : "";
    const sourceCode = typeof approval.payload.sourceCode === "string" ? approval.payload.sourceCode : "";
    if (!name || !sourceCode.trim()) {
      return { applied: false, kind: "extension_write", summary: "审批载荷缺少有效的扩展名称或源码内容，未写入扩展。" };
    }
    try {
      const saved = await this.saveExtensionSource({
        name,
        sourceCode,
        ...(typeof approval.payload.scopeKey === "string" ? { scopeKey: approval.payload.scopeKey } : {}),
        ...(typeof approval.payload.title === "string" ? { title: approval.payload.title } : {}),
        ...(typeof approval.payload.description === "string" ? { description: approval.payload.description } : {}),
        ...(approval.payload.mode === "restricted" || approval.payload.mode === "standard" ? { mode: approval.payload.mode } : {}),
        ...(typeof approval.payload.enabled === "boolean" ? { enabled: approval.payload.enabled } : {}),
        note: typeof approval.payload.note === "string" && approval.payload.note.trim() ? approval.payload.note.trim() : `approval:${approval.id}`,
        source: "ai",
      });
      return {
        applied: true,
        kind: "extension_write",
        summary: `已批准并热加载扩展「${saved.extension.title}」（${saved.extension.name} rev #${saved.revision.revision}）。`,
      };
    } catch (err) {
      return { applied: false, kind: "extension_write", summary: `扩展写入失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  private getActiveHookExtensions(hook: WorldExtensionHookName, scopeKey: string): WorldExtensionRecord[] {
    return this.deps.worldState
      .listExtensions({ enabled: true })
      .filter(
        (ext) =>
          ext.status !== "tripped" &&
          ext.status !== "disabled" &&
          ext.manifest.hooks.includes(hook) &&
          matchesFilterScope(ext.scopeKey, scopeKey),
      );
  }

  private async runOrderedHookStage(
    hook: "onEvent" | "onBeforeAgent",
    baseEvent: WorldEvent,
  ): Promise<ExtensionStageDispatchResult> {
    const candidates = this.getActiveHookExtensions(hook, baseEvent.scopeKey);
    if (candidates.length === 0) return { handled: false, decision: { action: "next" } };

    let currentEvent = baseEvent;
    let modified = false;
    let lastExtName: string | undefined;
    let lastReason: string | undefined;

    for (const ext of candidates) {
      try {
        const res = await this.invokeWithCircuitBreaker(ext, hook, currentEvent.scopeKey, currentEvent);
        if (res.decision.action === "modify") {
          currentEvent = { ...currentEvent, text: res.decision.textOverride };
          modified = true;
          lastExtName = ext.name;
          if (res.decision.reason) lastReason = res.decision.reason;
          continue;
        }
        if (res.decision.action !== "next") {
          return { handled: true, decision: res.decision, extName: ext.name };
        }
      } catch (err) {
        this.log(`[world:ext] ${hook} failed for ${ext.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (modified) {
      return {
        handled: true,
        decision: { action: "modify", textOverride: currentEvent.text ?? "", ...(lastReason ? { reason: lastReason } : {}) },
        ...(lastExtName ? { extName: lastExtName } : {}),
      };
    }
    return { handled: false, decision: { action: "next" } };
  }

  private async invokeWithCircuitBreaker(
    ext: WorldExtensionRecord,
    hook: WorldExtensionHookName,
    scopeKey: string,
    payload: unknown,
  ): Promise<ExtensionInvokeResult> {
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
