/**
 * Active Push right-side Drawer (`ProactiveSendDrawer`):
 * Sends text + drag/click/Ctrl+V uploaded images or files to a World scope
 * via `uploadWorldMedia` and `POST /api/world/runtime/send`.
 */
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { apiFetch } from "@prismshadow/penguin-web-plugin";
import { Button, Drawer, Input, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type { WorldScopeNode } from "../../../shared/vocabulary.js";
import { uploadWorldMedia, type WorldUploadedMedia } from "../../api";
import { friendlyWorldError } from "../../api-meta";
import { formatScopeHeaderTitle } from "./scope-helpers";

interface ProactiveSendResponse {
  ok: boolean;
  reason?: string;
  summary?: string;
}

interface UploadedAttachmentItem extends WorldUploadedMedia {
  id: string;
  previewUrl?: string;
}

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizeUploadFile(file: File): File {
  if (file.name.trim()) return file;
  const ext = file.type.startsWith("image/") ? (file.type.split("/")[1] ?? "png") : "bin";
  return new File([file], `paste-${Date.now()}.${ext}`, {
    type: file.type || "application/octet-stream",
  });
}

function extractClipboardFiles(e: ClipboardEvent<HTMLElement>): File[] {
  const out: File[] = [];
  const items = e.clipboardData?.items;
  if (items) {
    for (const item of Array.from(items)) {
      if (item.kind !== "file") continue;
      const f = item.getAsFile();
      if (f) out.push(normalizeUploadFile(f));
    }
  }
  if (out.length === 0 && e.clipboardData?.files?.length) {
    for (const f of Array.from(e.clipboardData.files)) {
      out.push(normalizeUploadFile(f));
    }
  }
  return out;
}

function AttachmentChipList({
  items,
  disabled,
  onRemove,
}: {
  items: readonly UploadedAttachmentItem[];
  disabled: boolean;
  onRemove: (id: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {items.map((item) => (
        <div
          key={item.id}
          className="flex max-w-full items-center gap-2 rounded-control border border-line bg-surface-muted px-2 py-1 text-xs"
        >
          {item.kind === "image" && item.previewUrl ? (
            <img
              src={item.previewUrl}
              alt={item.fileName}
              className="h-8 w-8 shrink-0 rounded object-cover border border-line"
            />
          ) : (
            <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-[11px] text-fg-subtle">
              {item.kind === "image" ? "图片" : "文件"}
            </span>
          )}
          <div className="min-w-0">
            <div className="max-w-[11rem] truncate font-medium text-fg">{item.fileName}</div>
            <div className="text-[11px] text-fg-muted">{formatAttachmentSize(item.sizeBytes)}</div>
          </div>
          <button
            type="button"
            aria-label={`移除 ${item.fileName}`}
            disabled={disabled}
            onClick={() => onRemove(item.id)}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-fg-muted hover:bg-surface hover:text-fg disabled:opacity-40"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

/** Right-side Drawer for Active Push: send text and drag/click/paste uploaded attachments. */
export function ProactiveSendDrawer({
  open,
  scope,
  onClose,
  onSent,
}: {
  open: boolean;
  scope: WorldScopeNode;
  onClose: () => void;
  onSent: () => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [replyToMessageId, setReplyToMessageId] = useState("");
  const [attachments, setAttachments] = useState<UploadedAttachmentItem[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [dragActive, setDragActive] = useState(false);
  const [sending, setSending] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewUrlsRef = useRef<Set<string>>(new Set());

  const revokeAllPreviews = () => {
    if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
    for (const url of previewUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    previewUrlsRef.current.clear();
  };

  useEffect(() => () => revokeAllPreviews(), []);

  const handleUploadFiles = async (rawFiles: FileList | readonly File[]) => {
    const list = Array.from(rawFiles).map(normalizeUploadFile);
    if (list.length === 0) return;

    setUploadingCount((c) => c + list.length);
    for (const file of list) {
      try {
        const uploaded = await uploadWorldMedia(file);
        let previewUrl: string | undefined;
        if (
          uploaded.kind === "image" &&
          typeof URL !== "undefined" &&
          typeof URL.createObjectURL === "function"
        ) {
          previewUrl = URL.createObjectURL(file);
          previewUrlsRef.current.add(previewUrl);
        }
        setAttachments((prev) => [
          ...prev,
          {
            ...uploaded,
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            ...(previewUrl ? { previewUrl } : {}),
          },
        ]);
      } catch (err) {
        toastError(friendlyWorldError(err, `上传「${file.name}」失败，请稍后重试。`));
      } finally {
        setUploadingCount((c) => Math.max(0, c - 1));
      }
    }
  };

  const handleRemoveAttachment = (id: string) => {
    setAttachments((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target?.previewUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(target.previewUrl);
        previewUrlsRef.current.delete(target.previewUrl);
      }
      return prev.filter((item) => item.id !== id);
    });
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    if (e.dataTransfer?.files?.length) {
      void handleUploadFiles(e.dataTransfer.files);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLElement>) => {
    const files = extractClipboardFiles(e);
    if (files.length === 0) return;
    if (!e.clipboardData?.getData("text/plain")) {
      e.preventDefault();
    }
    void handleUploadFiles(files);
  };

  const canSend = Boolean((text.trim() || attachments.length > 0) && uploadingCount === 0);

  const handleSend = async () => {
    if (!canSend || sending) return;
    setSending(true);
    try {
      const images = attachments.filter((a) => a.kind === "image").map((a) => a.filePath);
      const files = attachments.filter((a) => a.kind !== "image").map((a) => a.filePath);
      const replyId = replyToMessageId.trim();
      const res = await apiFetch<ProactiveSendResponse>("/api/world/runtime/send", {
        method: "POST",
        body: {
          scopeKey: scope.scopeKey,
          text: text.trim(),
          allowUnbound: true,
          ...(images.length > 0 ? { images } : {}),
          ...(files.length > 0 ? { files } : {}),
          ...(replyId ? { replyToMessageId: replyId } : {}),
        },
        server: null,
      });
      if (!res.ok) {
        toastError(res.reason || "发送失败，请检查机器人连接与目标权限。");
        return;
      }
      toastSuccess(res.summary || "消息已发出");
      setText("");
      setReplyToMessageId("");
      revokeAllPreviews();
      setAttachments([]);
      onClose();
      await onSent();
    } catch (err) {
      toastError(friendlyWorldError(err, "主动发送失败，请稍后重试。"));
    } finally {
      setSending(false);
    }
  };

  return (
    <Drawer open={open} side="right" title="发消息" onClose={onClose} widthClass="max-w-md">
      <div className="space-y-4 p-4" onPaste={handlePaste}>
        <div className="border-b border-line pb-2 text-xs text-fg-muted">
          发送目标：<span className="font-medium text-fg">{formatScopeHeaderTitle(scope)}</span>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="world-proactive-text" className="block text-xs font-medium text-fg">
            消息正文
          </label>
          <textarea
            id="world-proactive-text"
            rows={5}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="输入要发往该空间的内容，支持 Ctrl+V 粘贴截图…"
            className="w-full rounded-control border border-line bg-control px-3 py-2 text-sm text-fg placeholder:text-fg-subtle focus:border-accent focus:outline-none"
          />
        </div>

        <div className="space-y-2">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) {
                void handleUploadFiles(e.target.files);
              }
              e.target.value = "";
            }}
          />
          <div
            role="button"
            tabIndex={0}
            aria-label="上传图片或文件"
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            onDragOver={(e) => {
              e.preventDefault();
              if (!dragActive) setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
            className={`cursor-pointer rounded-control border border-dashed px-3 py-3 text-center text-xs transition-colors ${
              dragActive
                ? "border-accent bg-accent-muted text-fg"
                : "border-line bg-surface-muted/40 text-fg-muted hover:border-line-emphasis hover:text-fg"
            }`}
          >
            {uploadingCount > 0
              ? `正在上传 ${uploadingCount} 个附件…`
              : "拖拽文件至此、点击选择，或 Ctrl+V 粘贴截图（单文件 ≤ 20 MB）"}
          </div>

          <AttachmentChipList
            items={attachments}
            disabled={sending}
            onRemove={handleRemoveAttachment}
          />
        </div>

        <details className="text-xs text-fg-muted">
          <summary className="cursor-pointer select-none py-1 text-fg-subtle hover:text-fg">
            高级：回复指定消息
          </summary>
          <div className="mt-2">
            <Input
              label="回复指定消息 ID（可选）"
              size="sm"
              value={replyToMessageId}
              onChange={(e) => setReplyToMessageId(e.target.value)}
              placeholder="留空则直接发送新消息"
            />
          </div>
        </details>

        <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
          <Button variant="secondary" size="sm" disabled={sending} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={sending || !canSend}
            onClick={() => void handleSend()}
          >
            {sending ? "发送中…" : uploadingCount > 0 ? "等待上传…" : "立即发送"}
          </Button>
        </div>
      </div>
    </Drawer>
  );
}
