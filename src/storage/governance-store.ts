/**
 * SQLite store for human-in-the-loop governance state: visual approvals,
 * idempotent interaction receipts, and interactive `world_ask_user` questions.
 */

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { parseJsonObject } from "./world-db.js";
import type {
  WorldApprovalEffect,
  WorldApprovalKind,
  WorldApprovalRecord,
  WorldApprovalStatus,
  WorldQuestionOption,
  WorldQuestionRecord,
  WorldQuestionStatus,
} from "../shared/vocabulary.js";

const APPROVAL_KIND_LABELS: Readonly<Record<WorldApprovalKind, string>> = {
  cross_group_share: "跨群信息共享",
  group_reopen: "单群重开授权",
  file_send: "外部文件发送",
  github_pr_merge: "合并 GitHub PR",
  extension_write: "扩展插件代码写入",
};

const APPROVAL_STATUS_LABELS: Readonly<Record<WorldApprovalStatus, string>> = {
  pending: "待确认",
  approved: "已批准",
  rejected: "已拒绝",
};

export interface CreateWorldApprovalInput {
  id?: string;
  kind: WorldApprovalKind;
  title: string;
  summary: string;
  impact: string;
  sourceScopeKey?: string;
  targetScopeKey?: string;
  sessionId?: string;
  requestedBy?: string;
  payload?: Record<string, unknown>;
}

export interface ResolveApprovalGuardedInput {
  decision: "approved" | "rejected";
  resolvedBy: string;
  note?: string;
  viewVersion?: number;
  interactionId?: string;
}

export type ResolveApprovalGuardedResult =
  | { status: "not_found" }
  | {
      status: "duplicate";
      approval: WorldApprovalRecord;
      cachedEffect?: WorldApprovalEffect;
    }
  | {
      status: "stale_view";
      approval: WorldApprovalRecord;
      currentViewVersion: number;
      reason: string;
    }
  | {
      status: "already_resolved";
      approval: WorldApprovalRecord;
      reason: string;
    }
  | {
      status: "accepted";
      approval: WorldApprovalRecord;
    };

export interface UpsertWorldQuestionInput {
  id: string;
  scopeKey: string;
  sessionId?: string;
  question: string;
  options: WorldQuestionOption[];
  allowedSenderIds?: string[];
  status?: WorldQuestionStatus;
  selectedOptionId?: string;
  answerText?: string;
  answeredBy?: string;
  messageId?: string;
  renderMode?: "buttons" | "text";
  expiresAt: string;
  createdAt?: string;
  updatedAt?: string;
}

function mapApprovalRow(r: Record<string, unknown>): WorldApprovalRecord {
  const kind = (
    r.kind === "group_reopen" ||
    r.kind === "file_send" ||
    r.kind === "github_pr_merge" ||
    r.kind === "extension_write"
      ? r.kind
      : "cross_group_share"
  ) as WorldApprovalKind;
  const status = (
    r.status === "approved" || r.status === "rejected" ? r.status : "pending"
  ) as WorldApprovalStatus;
  return {
    id: r.id as string,
    kind,
    kindLabel: APPROVAL_KIND_LABELS[kind],
    status,
    title: r.title as string,
    summary: r.summary as string,
    impact: r.impact as string,
    ...(typeof r.source_scope_key === "string" && r.source_scope_key !== ""
      ? { sourceScopeKey: r.source_scope_key }
      : {}),
    ...(typeof r.target_scope_key === "string" && r.target_scope_key !== ""
      ? { targetScopeKey: r.target_scope_key }
      : {}),
    ...(typeof r.session_id === "string" && r.session_id !== "" ? { sessionId: r.session_id } : {}),
    ...(typeof r.requested_by === "string" && r.requested_by !== ""
      ? { requestedBy: r.requested_by }
      : {}),
    payload: parseJsonObject(r.payload_json),
    viewVersion:
      typeof r.view_version === "number" && Number.isFinite(r.view_version) && r.view_version >= 1
        ? Math.floor(r.view_version)
        : 1,
    createdAt: r.created_at as string,
    ...(typeof r.resolved_at === "string" && r.resolved_at !== "" ? { resolvedAt: r.resolved_at } : {}),
    ...(typeof r.resolved_by === "string" && r.resolved_by !== "" ? { resolvedBy: r.resolved_by } : {}),
    ...(typeof r.resolution_note === "string" && r.resolution_note !== ""
      ? { resolutionNote: r.resolution_note }
      : {}),
  };
}

function parseQuestionOptions(raw: unknown): WorldQuestionOption[] {
  try {
    const parsed = JSON.parse(typeof raw === "string" ? raw : "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
      .map((o) => ({
        id: typeof o.id === "string" ? o.id : "",
        label: typeof o.label === "string" ? o.label : "",
        ...(typeof o.description === "string" && o.description ? { description: o.description } : {}),
      }))
      .filter((o) => o.id && o.label);
  } catch {
    return [];
  }
}

function parseAllowedSenders(raw: unknown): string[] | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const clean = parsed.map((v) => String(v ?? "").trim()).filter(Boolean);
    return clean.length > 0 ? clean : undefined;
  } catch {
    return undefined;
  }
}

function mapQuestionRow(r: Record<string, unknown>): WorldQuestionRecord {
  const options = parseQuestionOptions(r.options_json);
  const allowedSenderIds = parseAllowedSenders(r.allowed_senders_json);
  const rawStatus = typeof r.status === "string" ? r.status : "pending";
  const status: WorldQuestionStatus =
    rawStatus === "answered" || rawStatus === "expired" || rawStatus === "cancelled"
      ? rawStatus
      : "pending";
  const rawRenderMode = typeof r.render_mode === "string" ? r.render_mode : undefined;
  const renderMode: "buttons" | "text" | undefined =
    rawRenderMode === "buttons" || rawRenderMode === "text" ? rawRenderMode : undefined;
  return {
    id: String(r.id ?? ""),
    scopeKey: String(r.scope_key ?? ""),
    ...(typeof r.session_id === "string" && r.session_id ? { sessionId: r.session_id } : {}),
    question: String(r.question ?? ""),
    options,
    ...(allowedSenderIds ? { allowedSenderIds } : {}),
    status,
    ...(typeof r.selected_option_id === "string" && r.selected_option_id
      ? { selectedOptionId: r.selected_option_id }
      : {}),
    ...(typeof r.answer_text === "string" && r.answer_text ? { answerText: r.answer_text } : {}),
    ...(typeof r.answered_by === "string" && r.answered_by ? { answeredBy: r.answered_by } : {}),
    ...(typeof r.message_id === "string" && r.message_id ? { messageId: r.message_id } : {}),
    ...(renderMode ? { renderMode } : {}),
    expiresAt: String(r.expires_at ?? ""),
    createdAt: String(r.created_at ?? ""),
    updatedAt: String(r.updated_at ?? ""),
  };
}

/**
 * Cohesive persistence store for `world_approvals`, `world_interaction_receipts`,
 * and `world_questions`.
 */
export class GovernanceStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly ensureSchema: () => void,
  ) {}

  listApprovals(status?: WorldApprovalStatus): WorldApprovalRecord[] {
    this.ensureSchema();
    const rows = status
      ? (this.db
          .prepare("SELECT * FROM world_approvals WHERE status = ? ORDER BY created_at DESC")
          .all(status) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM world_approvals
             ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC`,
          )
          .all() as Record<string, unknown>[]);
    return rows.map(mapApprovalRow);
  }

  findApproval(id: string): WorldApprovalRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT * FROM world_approvals WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapApprovalRow(row) : null;
  }

  createApproval(input: CreateWorldApprovalInput): WorldApprovalRecord {
    this.ensureSchema();
    const id = input.id ?? `apr_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO world_approvals
           (id, kind, status, title, summary, impact, source_scope_key, target_scope_key,
            session_id, requested_by, payload_json, created_at)
         VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.kind,
        input.title,
        input.summary,
        input.impact,
        input.sourceScopeKey ?? null,
        input.targetScopeKey ?? null,
        input.sessionId ?? null,
        input.requestedBy ?? null,
        JSON.stringify(input.payload ?? {}),
        now,
      );
    return this.findApproval(id)!;
  }

  resolveApproval(
    id: string,
    decision: "approved" | "rejected",
    resolvedBy: string,
    note?: string,
  ): WorldApprovalRecord | null {
    this.ensureSchema();
    const existing = this.findApproval(id);
    if (!existing) return null;
    if (existing.status !== "pending") return existing;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE world_approvals
           SET status = ?, view_version = view_version + 1, resolved_at = ?, resolved_by = ?, resolution_note = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(decision, now, resolvedBy, note ?? null, id);
    return this.findApproval(id);
  }

  private lookupDuplicateReceipt(
    interactionId: string,
    fallbackApprovalId: string,
  ): ResolveApprovalGuardedResult | null {
    const cached = this.db
      .prepare(
        "SELECT approval_id, response_json FROM world_interaction_receipts WHERE interaction_id = ?",
      )
      .get(interactionId) as { approval_id?: string; response_json?: string } | undefined;
    if (!cached) return null;
    const current = this.findApproval(cached.approval_id ?? fallbackApprovalId);
    if (!current) return null;
    const parsed = parseJsonObject(cached.response_json);
    const cachedEffect =
      parsed.effect && typeof parsed.effect === "object"
        ? (parsed.effect as WorldApprovalEffect)
        : undefined;
    return {
      status: "duplicate",
      approval: current,
      ...(cachedEffect ? { cachedEffect } : {}),
    };
  }

  resolveApprovalGuarded(
    id: string,
    input: ResolveApprovalGuardedInput,
  ): ResolveApprovalGuardedResult {
    this.ensureSchema();

    // 1. Idempotent replay check by interactionId (survives restarts; zero duplicate side effects).
    const interactionId = input.interactionId?.trim();
    if (interactionId) {
      const dup = this.lookupDuplicateReceipt(interactionId, id);
      if (dup) return dup;
    }

    const existing = this.findApproval(id);
    if (!existing) return { status: "not_found" };

    const currentVersion = existing.viewVersion ?? 1;

    // 2. View version optimistic concurrency check.
    if (input.viewVersion !== undefined && input.viewVersion !== currentVersion) {
      const extra =
        existing.status !== "pending"
          ? `（当前状态：${APPROVAL_STATUS_LABELS[existing.status]}，最新版本 v${currentVersion}）`
          : `（最新版本 v${currentVersion}）`;
      return {
        status: "stale_view",
        approval: existing,
        currentViewVersion: currentVersion,
        reason: `审批视图已过期，请刷新查看最新状态${extra}`,
      };
    }

    // 3. Concurrent already-resolved check.
    if (existing.status !== "pending") {
      return {
        status: "already_resolved",
        approval: existing,
        reason: `该审批请求已处理完成（当前状态：${APPROVAL_STATUS_LABELS[existing.status]}）。`,
      };
    }

    // 4. Atomic CAS update incrementing view_version.
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE world_approvals
           SET status = ?, view_version = view_version + 1, resolved_at = ?, resolved_by = ?, resolution_note = ?
         WHERE id = ? AND status = 'pending' AND view_version = ?`,
      )
      .run(input.decision, now, input.resolvedBy, input.note ?? null, id, currentVersion);

    if (Number(res.changes ?? 0) === 0) {
      const latest = this.findApproval(id)!;
      return {
        status: "already_resolved",
        approval: latest,
        reason: `该审批请求已由他人处理完成（当前状态：${APPROVAL_STATUS_LABELS[latest.status]}）。`,
      };
    }

    const updated = this.findApproval(id)!;
    if (interactionId) {
      this.recordInteractionReceipt(interactionId, updated.id, input.decision);
    }
    return { status: "accepted", approval: updated };
  }

  recordInteractionReceipt(
    interactionId: string,
    approvalId: string,
    decision: "approved" | "rejected",
    effect?: WorldApprovalEffect,
  ): void {
    this.ensureSchema();
    const trimmed = interactionId.trim();
    if (!trimmed) return;
    const now = new Date().toISOString();
    const responseJson = JSON.stringify(effect ? { effect } : {});
    this.db
      .prepare(
        `INSERT INTO world_interaction_receipts (interaction_id, approval_id, decision, response_json, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(interaction_id) DO UPDATE SET response_json = excluded.response_json`,
      )
      .run(trimmed, approvalId, decision, responseJson, now);
  }

  listQuestions(filter?: {
    scopeKey?: string;
    status?: WorldQuestionStatus;
  }): WorldQuestionRecord[] {
    this.ensureSchema();
    const scopeKey = filter?.scopeKey?.trim();
    const status = filter?.status?.trim();
    let rows: Record<string, unknown>[];
    if (scopeKey && status) {
      rows = this.db
        .prepare(
          "SELECT * FROM world_questions WHERE scope_key = ? AND status = ? ORDER BY updated_at DESC LIMIT 100",
        )
        .all(scopeKey, status) as Record<string, unknown>[];
    } else if (scopeKey) {
      rows = this.db
        .prepare("SELECT * FROM world_questions WHERE scope_key = ? ORDER BY updated_at DESC LIMIT 100")
        .all(scopeKey) as Record<string, unknown>[];
    } else if (status) {
      rows = this.db
        .prepare("SELECT * FROM world_questions WHERE status = ? ORDER BY updated_at DESC LIMIT 100")
        .all(status) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare("SELECT * FROM world_questions ORDER BY updated_at DESC LIMIT 100")
        .all() as Record<string, unknown>[];
    }
    return rows.map(mapQuestionRow);
  }

  findQuestion(id: string): WorldQuestionRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT * FROM world_questions WHERE id = ?")
      .get(id.trim()) as Record<string, unknown> | undefined;
    return row ? mapQuestionRow(row) : null;
  }

  upsertQuestion(input: UpsertWorldQuestionInput): WorldQuestionRecord {
    this.ensureSchema();
    const id = input.id.trim();
    const existing = this.findQuestion(id);
    const now = input.updatedAt ?? new Date().toISOString();
    const createdAt = input.createdAt ?? existing?.createdAt ?? now;
    const scopeKey = input.scopeKey.trim() || existing?.scopeKey || "";
    const sessionId = input.sessionId ?? existing?.sessionId ?? null;
    const question = input.question || existing?.question || "";
    const options = input.options.length > 0 ? input.options : (existing?.options ?? []);
    const allowedSenderIds = input.allowedSenderIds ?? existing?.allowedSenderIds;
    const status: WorldQuestionStatus = input.status ?? existing?.status ?? "pending";
    const selectedOptionId = input.selectedOptionId ?? existing?.selectedOptionId ?? null;
    const answerText = input.answerText ?? existing?.answerText ?? null;
    const answeredBy = input.answeredBy ?? existing?.answeredBy ?? null;
    const messageId = input.messageId ?? existing?.messageId ?? null;
    const renderMode = input.renderMode ?? existing?.renderMode ?? null;
    const expiresAt = input.expiresAt || existing?.expiresAt || now;

    this.db
      .prepare(
        `INSERT INTO world_questions
           (id, scope_key, session_id, question, options_json, allowed_senders_json, status, selected_option_id, answer_text, answered_by, message_id, render_mode, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           scope_key = excluded.scope_key,
           session_id = excluded.session_id,
           question = excluded.question,
           options_json = excluded.options_json,
           allowed_senders_json = excluded.allowed_senders_json,
           status = excluded.status,
           selected_option_id = excluded.selected_option_id,
           answer_text = excluded.answer_text,
           answered_by = excluded.answered_by,
           message_id = excluded.message_id,
           render_mode = excluded.render_mode,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        scopeKey,
        sessionId,
        question,
        JSON.stringify(options),
        allowedSenderIds && allowedSenderIds.length > 0 ? JSON.stringify(allowedSenderIds) : null,
        status,
        selectedOptionId,
        answerText,
        answeredBy,
        messageId,
        renderMode,
        expiresAt,
        createdAt,
        now,
      );
    return this.findQuestion(id)!;
  }

  deleteQuestion(id: string): boolean {
    this.ensureSchema();
    const res = this.db
      .prepare("DELETE FROM world_questions WHERE id = ?")
      .run(id.trim());
    return Number(res.changes ?? 0) > 0;
  }
}
