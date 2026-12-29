/**
 * Reusable L2 Avatar Image Fetcher & Two-Tier (Memory LRU + Disk) Cache.
 *
 * Security & maintenance guarantees:
 * - Strictly verifies raster image magic bytes (PNG / JPEG / GIF / WebP); rejects HTML, JSON, and SVG.
 * - Enforces byte cap (<= 2 MiB) and request timeout (default 8 s).
 * - Never leaks credentials/tokens in errors, cache metadata, or returned payloads.
 * - Single-flight deduplication prevents thundering herds when a message stream renders many rows.
 * - Positive cache (24h) + negative cache (15m) backed by optional disk directory under `<mediaStagingDir>/avatars`.
 */

import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { WorldAvatarRequest } from "../shared/vocabulary.js";
import type { WorldAvatarPayload } from "./types.js";

const DEFAULT_FETCH_TIMEOUT_MS = 8_000;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const DEFAULT_POSITIVE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_NEGATIVE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_MEMORY_ENTRIES = 200;

interface CacheEntry {
  payload: WorldAvatarPayload | null;
  expiresAtMs: number;
}

interface DiskMeta {
  mimeType: string;
  etag: string;
  source?: string;
  expiresAtMs: number;
}

/** Sniffs raster image MIME type from file magic bytes (returns null for non-raster or SVG). */
export function detectRasterImageMime(bytes: Buffer): string | null {
  if (bytes.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: GIF87a / GIF89a
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

/** Downloads an image URL with strict MIME magic-byte verification, byte limit, and timeout. Never throws. */
export async function fetchSafeAvatarImage(
  url: string,
  opts?: {
    headers?: Record<string, string>;
    source?: string;
    timeoutMs?: number;
    maxBytes?: number;
  },
): Promise<WorldAvatarPayload | null> {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  const maxBytes = Math.min(opts?.maxBytes ?? MAX_AVATAR_BYTES, MAX_AVATAR_BYTES);
  try {
    const res = await fetch(trimmed, {
      method: "GET",
      headers: {
        accept: "image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5",
        ...(opts?.headers ?? {}),
      },
      redirect: "follow",
      signal: AbortSignal.timeout(opts?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const contentLen = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(contentLen) && contentLen > maxBytes) return null;
    const raw = Buffer.from(await res.arrayBuffer());
    if (raw.length === 0 || raw.length > maxBytes) return null;
    const mimeType = detectRasterImageMime(raw);
    if (!mimeType) return null;
    const etag = createHash("sha256").update(raw).digest("hex").slice(0, 24);
    return {
      data: raw,
      mimeType,
      etag,
      ...(opts?.source ? { source: opts.source } : {}),
    };
  } catch {
    return null;
  }
}

export interface WorldAvatarCacheOptions {
  cacheDir?: string;
  positiveTtlMs?: number;
  negativeTtlMs?: number;
  maxMemoryEntries?: number;
  now?: () => number;
}

function buildAvatarCacheKey(req: WorldAvatarRequest): string {
  const target = req.kind === "bot" ? req.targetId.trim() || req.botId : req.targetId.trim();
  const scope = req.kind === "chat" && req.scopeKey ? req.scopeKey.trim() : "";
  return `${req.platform}|${req.botId.trim()}|${req.kind}|${target}|${scope}`;
}

function hashCacheKey(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 32);
}

/** Bounded memory + optional disk cache with in-flight deduplication for platform avatars. */
export class WorldAvatarCache {
  private readonly memory = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<WorldAvatarPayload | null>>();
  private readonly cacheDir?: string;
  private readonly positiveTtlMs: number;
  private readonly negativeTtlMs: number;
  private readonly maxMemoryEntries: number;
  private readonly now: () => number;

  constructor(opts: WorldAvatarCacheOptions = {}) {
    this.cacheDir = opts.cacheDir?.trim() || undefined;
    this.positiveTtlMs = Math.max(1_000, opts.positiveTtlMs ?? DEFAULT_POSITIVE_TTL_MS);
    this.negativeTtlMs = Math.max(1_000, opts.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS);
    this.maxMemoryEntries = Math.max(16, opts.maxMemoryEntries ?? DEFAULT_MAX_MEMORY_ENTRIES);
    this.now = opts.now ?? (() => Date.now());
  }

  private setMemory(key: string, entry: CacheEntry): void {
    if (this.memory.has(key)) {
      this.memory.delete(key);
    } else if (this.memory.size >= this.maxMemoryEntries) {
      const oldest = this.memory.keys().next().value;
      if (oldest !== undefined) this.memory.delete(oldest);
    }
    this.memory.set(key, entry);
  }

  private async readDisk(key: string): Promise<CacheEntry | null> {
    if (!this.cacheDir) return null;
    const hash = hashCacheKey(key);
    const metaPath = path.join(this.cacheDir, `${hash}.json`);
    const binPath = path.join(this.cacheDir, `${hash}.bin`);
    try {
      const metaRaw = await fsp.readFile(metaPath, "utf8");
      const meta = JSON.parse(metaRaw) as Partial<DiskMeta>;
      if (typeof meta.expiresAtMs !== "number" || meta.expiresAtMs <= this.now()) {
        return null;
      }
      if (typeof meta.mimeType !== "string" || typeof meta.etag !== "string") return null;
      const data = await fsp.readFile(binPath);
      if (data.length === 0 || data.length > MAX_AVATAR_BYTES) return null;
      return {
        expiresAtMs: meta.expiresAtMs,
        payload: {
          data,
          mimeType: meta.mimeType,
          etag: meta.etag,
          ...(typeof meta.source === "string" ? { source: meta.source } : {}),
        },
      };
    } catch {
      return null;
    }
  }

  private async writeDisk(key: string, payload: WorldAvatarPayload, expiresAtMs: number): Promise<void> {
    if (!this.cacheDir) return;
    const hash = hashCacheKey(key);
    const metaPath = path.join(this.cacheDir, `${hash}.json`);
    const binPath = path.join(this.cacheDir, `${hash}.bin`);
    try {
      await fsp.mkdir(this.cacheDir, { recursive: true });
      const meta: DiskMeta = {
        mimeType: payload.mimeType,
        etag: payload.etag,
        ...(payload.source ? { source: payload.source } : {}),
        expiresAtMs,
      };
      await Promise.all([
        fsp.writeFile(binPath, payload.data),
        fsp.writeFile(metaPath, JSON.stringify(meta), "utf8"),
      ]);
    } catch {
      // Best-effort disk cache — never fail avatar delivery on disk write issues
    }
  }

  async resolve(
    req: WorldAvatarRequest,
    fetcher: () => Promise<WorldAvatarPayload | null>,
    opts?: { refresh?: boolean },
  ): Promise<WorldAvatarPayload | null> {
    const key = buildAvatarCacheKey(req);
    const nowMs = this.now();

    if (!opts?.refresh) {
      const mem = this.memory.get(key);
      if (mem && mem.expiresAtMs > nowMs) {
        this.memory.delete(key);
        this.memory.set(key, mem);
        return mem.payload;
      }
      const disk = await this.readDisk(key);
      if (disk) {
        this.setMemory(key, disk);
        return disk.payload;
      }
    }

    const existing = this.inflight.get(key);
    if (existing) return existing;

    const job = (async (): Promise<WorldAvatarPayload | null> => {
      try {
        const result = await fetcher();
        const ttl = result ? this.positiveTtlMs : this.negativeTtlMs;
        const expiresAtMs = this.now() + ttl;
        this.setMemory(key, { payload: result, expiresAtMs });
        if (result) {
          await this.writeDisk(key, result, expiresAtMs);
        }
        return result;
      } catch {
        this.setMemory(key, { payload: null, expiresAtMs: this.now() + this.negativeTtlMs });
        return null;
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, job);
    return job;
  }

  clear(): void {
    this.memory.clear();
  }
}
