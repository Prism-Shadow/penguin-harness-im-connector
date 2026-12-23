/**
 * Safe local staging for user-uploaded World media attachments (images & documents).
 *
 * Enforces size limits (<= 20 MB), strict extension allowlist, filename sanitization
 * against path traversal / control characters, and automatic 24h TTL pruning.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const WORLD_UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
export const WORLD_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
export const WORLD_UPLOAD_DIR_NAME = "world-uploads";

const MAX_SAFE_STEM_LENGTH = 100;

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".svg",
]);

const DOCUMENT_MEDIA_EXTENSIONS = new Set([
  ".pdf",
  ".txt",
  ".md",
  ".csv",
  ".json",
  ".log",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".zip",
  ".tar",
  ".gz",
  ".mp3",
  ".wav",
  ".ogg",
  ".m4a",
  ".mp4",
]);

const ALLOWED_EXTENSIONS = new Set<string>([
  ...IMAGE_EXTENSIONS,
  ...DOCUMENT_MEDIA_EXTENSIONS,
]);

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".log": "text/plain",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
};

const MIME_TO_DEFAULT_EXT: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/svg+xml": ".svg",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "application/json": ".json",
  "application/zip": ".zip",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "video/mp4": ".mp4",
};

export interface WorldUploadedMediaInput {
  fileName: string;
  mimeType?: string;
  bytes: Uint8Array;
}

export interface WorldUploadedMediaResult {
  filePath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  kind: "image" | "file";
}

export class WorldMediaUploadError extends Error {
  readonly statusCode: 400 | 413;
  readonly code: string;

  constructor(statusCode: 400 | 413, code: string, message: string) {
    super(message);
    this.name = "WorldMediaUploadError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

function normalizeMimeType(raw?: string): string {
  if (!raw) return "";
  return raw.split(";")[0]?.trim().toLowerCase() ?? "";
}

function sanitizeUploadFileName(rawName: string, normalizedMime: string): {
  safeName: string;
  ext: string;
} {
  const withoutControls = rawName.replace(/[\u0000-\u001f\u007f]+/g, "").trim();
  const segments = withoutControls.split(/[\\/]+/).filter((s) => s !== "" && s !== "." && s !== "..");
  const lastSegment = segments.length > 0 ? segments[segments.length - 1]! : "";
  const cleaned = lastSegment
    .replace(/\.\.+/g, ".")
    .replace(/[<>:"|?*]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/^[._]+/, "")
    .replace(/[.\s]+$/, "");

  if (!cleaned) {
    throw new WorldMediaUploadError(400, "invalid_file_name", "文件名不能为空或包含非法路径字符。");
  }

  const lastDot = cleaned.lastIndexOf(".");
  let stem = lastDot > 0 ? cleaned.slice(0, lastDot) : cleaned;
  let ext = lastDot > 0 ? cleaned.slice(lastDot).toLowerCase() : "";

  if (!ext && normalizedMime && MIME_TO_DEFAULT_EXT[normalizedMime]) {
    ext = MIME_TO_DEFAULT_EXT[normalizedMime]!;
  }
  if (!ext || !ALLOWED_EXTENSIONS.has(ext)) {
    throw new WorldMediaUploadError(
      400,
      "disallowed_file_type",
      `不支持的文件类型${ext ? `（${ext}）` : ""}，仅允许常见图片、文档与音视频附件。`,
    );
  }

  stem = stem.replace(/[.\s]+$/, "").slice(0, MAX_SAFE_STEM_LENGTH) || "attachment";
  return { safeName: `${stem}${ext}`, ext };
}

/** Removes expired staged upload files older than `maxAgeMs` (default 24h). */
export function pruneExpiredWorldUploads(
  uploadDir: string,
  maxAgeMs = WORLD_UPLOAD_TTL_MS,
): number {
  if (!fs.existsSync(uploadDir)) return 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(uploadDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const now = Date.now();
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(uploadDir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      if (now - stat.mtimeMs > maxAgeMs) {
        fs.unlinkSync(fullPath);
        removed += 1;
      }
    } catch {
      // Best-effort pruning; skip files concurrently removed or locked.
    }
  }
  return removed;
}

/** Validates, sanitizes, prunes expired staging files, and saves an uploaded World media attachment. */
export function saveUploadedWorldMedia(
  dataRoot: string,
  input: WorldUploadedMediaInput,
): WorldUploadedMediaResult {
  if (!input.bytes || input.bytes.byteLength === 0) {
    throw new WorldMediaUploadError(400, "empty_upload_file", "上传文件内容为空。");
  }
  if (input.bytes.byteLength > WORLD_UPLOAD_MAX_BYTES) {
    throw new WorldMediaUploadError(
      413,
      "file_too_large",
      `上传文件超过最大限制（20 MB），当前大小约 ${(input.bytes.byteLength / (1024 * 1024)).toFixed(1)} MB。`,
    );
  }
  if (typeof input.fileName !== "string" || input.fileName.trim() === "") {
    throw new WorldMediaUploadError(400, "invalid_file_name", "必须提供有效的文件名 fileName。");
  }

  const normalizedMime = normalizeMimeType(input.mimeType);
  const { safeName, ext } = sanitizeUploadFileName(input.fileName, normalizedMime);

  const uploadDir = path.resolve(dataRoot, WORLD_UPLOAD_DIR_NAME);
  fs.mkdirSync(uploadDir, { recursive: true });
  pruneExpiredWorldUploads(uploadDir, WORLD_UPLOAD_TTL_MS);

  const uniqueName = `${Date.now()}-${randomBytes(4).toString("hex")}-${safeName}`;
  const filePath = path.resolve(uploadDir, uniqueName);
  const uploadDirPrefix = uploadDir.endsWith(path.sep) ? uploadDir : `${uploadDir}${path.sep}`;
  if (!filePath.startsWith(uploadDirPrefix)) {
    throw new WorldMediaUploadError(400, "invalid_file_name", "文件名解析超出安全上传目录范围。");
  }

  fs.writeFileSync(filePath, input.bytes);

  const effectiveMime = normalizedMime || EXTENSION_MIME_MAP[ext] || "application/octet-stream";
  const kind: "image" | "file" =
    IMAGE_EXTENSIONS.has(ext) || effectiveMime.startsWith("image/") ? "image" : "file";

  return {
    filePath,
    fileName: safeName,
    mimeType: effectiveMime,
    sizeBytes: input.bytes.byteLength,
    kind,
  };
}
