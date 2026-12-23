/**
 * Zero-Dependency Controlled ZIP Codec for World Extension Bundles (C23).
 *
 * Uses ONLY Node built-in `node:zlib` (`deflateRawSync`, `inflateRawSync`) + IEEE CRC-32.
 * Hardened against Zip-Slip traversal, Unix symlinks, zip bombs (`maxOutputLength`),
 * CRC-32 tampering, encrypted entries, and file-count / byte-budget overflows.
 *
 * Strict L4 DAG: imports ONLY `node:zlib` and `./runtime-bridge.js`.
 */
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { WorldControllerError } from "./runtime-bridge.js";

const LOCAL_FILE_SIG = 0x04034b50;
const CENTRAL_DIR_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_ENCRYPTED_FLAG = 0x0001;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const UNIX_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_DIR_MODE = 0o040000;
const UNIX_REGULAR_ATTR = (0o100644 << 16) >>> 0;
const MAX_EOCD_SEARCH = 65557;

export const DEFAULT_ZIP_MAX_TOTAL_BYTES = 2 * 1024 * 1024;
export const DEFAULT_ZIP_MAX_FILES = 32;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

/** Computes standard IEEE 802.3 CRC-32 checksum over a Buffer. */
export function computeZipCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function validateZipEntryPath(rawPath: string, allowTrailingSlash: boolean): string {
  if (typeof rawPath !== "string" || !rawPath) {
    throw new WorldControllerError(400, "zip_invalid_path", "ZIP 条目路径不能为空。");
  }
  if (rawPath.includes("\0") || rawPath.includes("\\") || rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath)) {
    throw new WorldControllerError(400, "zip_path_traversal", `检测到非法 ZIP 路径：「${rawPath}」。`);
  }
  if (!allowTrailingSlash && rawPath.endsWith("/")) {
    throw new WorldControllerError(400, "zip_invalid_path", `ZIP 文件路径不能以斜杠结尾：「${rawPath}」。`);
  }
  const stripped = allowTrailingSlash ? rawPath.replace(/\/+$/, "") : rawPath;
  const segments = stripped.split("/");
  if (!stripped || segments.some((s) => !s || s === "." || s === "..")) {
    throw new WorldControllerError(400, "zip_path_traversal", `检测到 ZIP 路径穿越（Zip-Slip）：「${rawPath}」。`);
  }
  return segments.join("/");
}

/** Encodes UTF-8 file entries into a standard DEFLATE ZIP archive Buffer. */
export function encodeZipEntries(entries: ReadonlyArray<{ path: string; data: Buffer | string }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const safePath = validateZipEntryPath(entry.path, false);
    const nameBuf = Buffer.from(safePath, "utf8");
    const rawBuf = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : entry.data;
    const crc = computeZipCrc32(rawBuf);
    const compressed = deflateRawSync(rawBuf);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(LOCAL_FILE_SIG, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    lh.writeUInt16LE(METHOD_DEFLATE, 8);
    lh.writeUInt16LE(0x0021, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(CENTRAL_DIR_SIG, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    cd.writeUInt16LE(METHOD_DEFLATE, 10);
    cd.writeUInt16LE(0x0021, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(UNIX_REGULAR_ATTR, 38);
    cd.writeUInt32LE(offset, 42);

    localParts.push(lh, nameBuf, compressed);
    cdParts.push(cd, nameBuf);
    offset += lh.length + nameBuf.length + compressed.length;
  }

  const cdSize = cdParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...cdParts, eocd]);
}

function findEocdOffset(buf: Buffer): number {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new WorldControllerError(400, "invalid_zip_archive", "无效的 ZIP 文件：数据长度不足。");
  }
  const minOff = Math.max(0, buf.length - MAX_EOCD_SEARCH);
  for (let i = buf.length - 22; i >= minOff; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG && i + 22 + buf.readUInt16LE(i + 20) === buf.length) return i;
  }
  throw new WorldControllerError(400, "invalid_zip_archive", "无效的 ZIP 文件：未找到 EOCD 结束记录。");
}

function inflateZipPayload(method: number, payload: Buffer, remaining: number, maxTotal: number): Buffer {
  if (method === METHOD_STORED) {
    if (payload.length > remaining) {
      throw new WorldControllerError(400, "zip_too_large", `ZIP 解压后总体积超过 ${maxTotal} 字节上限。`);
    }
    return Buffer.from(payload);
  }
  if (method !== METHOD_DEFLATE) {
    throw new WorldControllerError(400, "unsupported_zip_method", `不支持的 ZIP 压缩算法（method=${method}）。`);
  }
  try {
    return inflateRawSync(payload, { maxOutputLength: remaining });
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ERR_BUFFER_TOO_LARGE") {
      throw new WorldControllerError(400, "zip_too_large", `检测到 ZIP 炸弹：解压体积超过 ${maxTotal} 字节上限。`);
    }
    throw new WorldControllerError(400, "invalid_zip_archive", `ZIP 解压失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

interface ParsedCdEntry {
  rawName: string;
  method: number;
  expectedCrc: number;
  compSize: number;
  uncompSize: number;
  unixMode: number;
  localOff: number;
  nextPos: number;
}

function parseCentralDirEntry(buf: Buffer, pos: number, cdEnd: number): ParsedCdEntry {
  if (pos + 46 > cdEnd || buf.readUInt32LE(pos) !== CENTRAL_DIR_SIG) {
    throw new WorldControllerError(400, "invalid_zip_archive", "ZIP 中央目录条目损坏或截断。");
  }
  const flags = buf.readUInt16LE(pos + 8);
  const nameLen = buf.readUInt16LE(pos + 28);
  const extraLen = buf.readUInt16LE(pos + 30);
  const commentLen = buf.readUInt16LE(pos + 32);
  const nextPos = pos + 46 + nameLen + extraLen + commentLen;
  if (nextPos > cdEnd) {
    throw new WorldControllerError(400, "invalid_zip_archive", "ZIP 中央目录文件名长度越界。");
  }
  if ((flags & ZIP_ENCRYPTED_FLAG) !== 0) {
    throw new WorldControllerError(400, "zip_encrypted_rejected", "暂不支持加密的 ZIP 压缩包。");
  }
  return {
    rawName: buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8"),
    method: buf.readUInt16LE(pos + 10),
    expectedCrc: buf.readUInt32LE(pos + 16),
    compSize: buf.readUInt32LE(pos + 20),
    uncompSize: buf.readUInt32LE(pos + 24),
    unixMode: (buf.readUInt32LE(pos + 38) >>> 16) & UNIX_TYPE_MASK,
    localOff: buf.readUInt32LE(pos + 42),
    nextPos,
  };
}

function extractLocalEntry(buf: Buffer, cdOffset: number, entry: ParsedCdEntry, remaining: number, maxTotal: number): Buffer {
  if (entry.localOff + 30 > cdOffset || buf.readUInt32LE(entry.localOff) !== LOCAL_FILE_SIG) {
    throw new WorldControllerError(400, "invalid_zip_archive", "ZIP 本地文件头签名无效或越界。");
  }
  const dataStart = entry.localOff + 30 + buf.readUInt16LE(entry.localOff + 26) + buf.readUInt16LE(entry.localOff + 28);
  const dataEnd = dataStart + entry.compSize;
  if (dataEnd > cdOffset) {
    throw new WorldControllerError(400, "invalid_zip_archive", "ZIP 文件截断：条目数据区越界。");
  }
  const data = inflateZipPayload(entry.method, buf.subarray(dataStart, dataEnd), remaining, maxTotal);
  if (computeZipCrc32(data) !== entry.expectedCrc) {
    throw new WorldControllerError(400, "zip_crc_mismatch", "ZIP 文件完整性校验失败（CRC-32 不匹配）。");
  }
  return data;
}

/** Decodes a ZIP Buffer with Zip-Slip, symlink, CRC-32, file-count, and zip-bomb guards. */
export function decodeZipEntries(
  buf: Buffer,
  opts?: { maxTotalBytes?: number; maxFiles?: number },
): Array<{ path: string; data: Buffer }> {
  const maxTotal = Math.max(1024, Math.floor(opts?.maxTotalBytes ?? DEFAULT_ZIP_MAX_TOTAL_BYTES));
  const maxFiles = Math.max(1, Math.floor(opts?.maxFiles ?? DEFAULT_ZIP_MAX_FILES));
  const eocdOff = findEocdOffset(buf);
  if (buf.readUInt16LE(eocdOff + 4) !== 0 || buf.readUInt16LE(eocdOff + 6) !== 0) {
    throw new WorldControllerError(400, "invalid_zip_archive", "不支持分卷 ZIP 压缩包。");
  }
  const totalEntries = buf.readUInt16LE(eocdOff + 10);
  const cdSize = buf.readUInt32LE(eocdOff + 12);
  const cdOffset = buf.readUInt32LE(eocdOff + 16);
  const cdEnd = cdOffset + cdSize;
  if (cdEnd > eocdOff) {
    throw new WorldControllerError(400, "invalid_zip_archive", "ZIP 中央目录偏移或长度越界。");
  }
  if (totalEntries > Math.max(maxFiles * 4, 256)) {
    throw new WorldControllerError(400, "zip_too_many_files", `ZIP 条目总数超过上限（最多 ${maxFiles} 个文件）。`);
  }

  const results: Array<{ path: string; data: Buffer }> = [];
  let totalBytes = 0;
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    const entry = parseCentralDirEntry(buf, pos, cdEnd);
    pos = entry.nextPos;
    if (entry.unixMode === UNIX_SYMLINK_MODE) {
      throw new WorldControllerError(400, "zip_symlink_rejected", `已拒绝包含符号链接的 ZIP 条目：「${entry.rawName}」。`);
    }
    if (entry.rawName.endsWith("/") || entry.unixMode === UNIX_DIR_MODE) {
      validateZipEntryPath(entry.rawName, true);
      continue;
    }
    const safePath = validateZipEntryPath(entry.rawName, false);
    if (results.length >= maxFiles) {
      throw new WorldControllerError(400, "zip_too_many_files", `ZIP 文件数量超过上限（最多 ${maxFiles} 个文件）。`);
    }
    if (entry.uncompSize > maxTotal || totalBytes + entry.uncompSize > maxTotal) {
      throw new WorldControllerError(400, "zip_too_large", `ZIP 解压后总体积超过 ${maxTotal} 字节上限。`);
    }
    const data = extractLocalEntry(buf, cdOffset, entry, maxTotal - totalBytes, maxTotal);
    totalBytes += data.length;
    results.push({ path: safePath, data });
  }
  return results;
}
