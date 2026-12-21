/**
 * Zero-dependency binary Protobuf codec for Feishu Official WS Long Connection (`pbbp2.Frame`).
 *
 * Wire schema (proto2):
 *   message Header { required string key = 1; required string value = 2; }
 *   message Frame {
 *     required uint64 SeqID = 1;
 *     required uint64 LogID = 2;
 *     required int32 service = 3;
 *     required int32 method = 4;            // 0 = CONTROL (ping/pong), 1 = DATA (event/card)
 *     repeated Header headers = 5;          // type, message_id, sum, seq, biz_rt, ...
 *     optional string payload_encoding = 6;
 *     optional string payload_type = 7;
 *     optional bytes payload = 8;
 *     optional string LogIDNew = 9;
 *   }
 */

export const FEISHU_FRAME_METHOD_CONTROL = 0;
export const FEISHU_FRAME_METHOD_DATA = 1;

const DEFAULT_CHUNK_TTL_MS = 10_000;
const MAX_CHUNK_GROUPS = 512;
const MAX_CHUNK_SUM = 256;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export interface FeishuProtoHeader {
  key: string;
  value: string;
}

export interface FeishuProtoFrame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: FeishuProtoHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  logIdNew?: string;
}

export interface FeishuProtoFrameInput {
  seqId: bigint | number;
  logId: bigint | number;
  service: number;
  method: number;
  headers?: readonly FeishuProtoHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  logIdNew?: string;
}

function encodeVarint(value: bigint): Uint8Array {
  let v = BigInt.asUintN(64, value);
  const bytes: number[] = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Uint8Array.from(bytes);
}

function encodeTag(fieldNumber: number, wireType: number): Uint8Array {
  return encodeVarint(BigInt((fieldNumber << 3) | wireType));
}

function encodeBytesField(fieldNumber: number, data: Uint8Array): Uint8Array[] {
  return [encodeTag(fieldNumber, 2), encodeVarint(BigInt(data.length)), data];
}

function encodeStringField(fieldNumber: number, text: string): Uint8Array[] {
  return encodeBytesField(fieldNumber, utf8Encoder.encode(text));
}

function concatUint8Arrays(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function encodeHeader(header: FeishuProtoHeader): Uint8Array {
  return concatUint8Arrays([
    ...encodeStringField(1, header.key),
    ...encodeStringField(2, header.value),
  ]);
}

function readVarint(buf: Uint8Array, startOffset: number): { value: bigint; offset: number } {
  let offset = startOffset;
  let result = 0n;
  let shift = 0n;
  while (offset < buf.length) {
    const byte = buf[offset++]!;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, offset };
    }
    shift += 7n;
    if (shift > 63n) {
      throw new Error("Feishu protobuf varint overflow");
    }
  }
  throw new Error("Feishu protobuf unexpected EOF while reading varint");
}

function readLengthDelimited(
  buf: Uint8Array,
  startOffset: number,
): { bytes: Uint8Array; offset: number } {
  const lenRes = readVarint(buf, startOffset);
  const len = Number(lenRes.value);
  if (!Number.isSafeInteger(len) || len < 0 || lenRes.offset + len > buf.length) {
    throw new Error("Feishu protobuf length-delimited field out of bounds");
  }
  return {
    bytes: buf.subarray(lenRes.offset, lenRes.offset + len),
    offset: lenRes.offset + len,
  };
}

function skipWireField(buf: Uint8Array, offset: number, wireType: number): number {
  if (wireType === 0) return readVarint(buf, offset).offset;
  if (wireType === 1) {
    if (offset + 8 > buf.length) throw new Error("Feishu protobuf fixed64 out of bounds");
    return offset + 8;
  }
  if (wireType === 2) return readLengthDelimited(buf, offset).offset;
  if (wireType === 5) {
    if (offset + 4 > buf.length) throw new Error("Feishu protobuf fixed32 out of bounds");
    return offset + 4;
  }
  throw new Error(`Unsupported Feishu protobuf wire type: ${wireType}`);
}

function decodeHeader(buf: Uint8Array): FeishuProtoHeader {
  let key = "";
  let value = "";
  let offset = 0;
  while (offset < buf.length) {
    const tagRes = readVarint(buf, offset);
    offset = tagRes.offset;
    const fieldNum = Number(tagRes.value >> 3n);
    const wireType = Number(tagRes.value & 7n);
    if (fieldNum === 1 && wireType === 2) {
      const str = readLengthDelimited(buf, offset);
      key = utf8Decoder.decode(str.bytes);
      offset = str.offset;
    } else if (fieldNum === 2 && wireType === 2) {
      const str = readLengthDelimited(buf, offset);
      value = utf8Decoder.decode(str.bytes);
      offset = str.offset;
    } else {
      offset = skipWireField(buf, offset, wireType);
    }
  }
  return { key, value };
}

/** Encodes a `pbbp2.Frame` into proto2 binary wire format. */
export function encodeFeishuFrame(frame: FeishuProtoFrameInput): Uint8Array {
  const parts: Uint8Array[] = [
    encodeTag(1, 0),
    encodeVarint(BigInt(frame.seqId)),
    encodeTag(2, 0),
    encodeVarint(BigInt(frame.logId)),
    encodeTag(3, 0),
    encodeVarint(BigInt(Math.trunc(frame.service))),
    encodeTag(4, 0),
    encodeVarint(BigInt(Math.trunc(frame.method))),
  ];
  for (const hdr of frame.headers ?? []) {
    parts.push(...encodeBytesField(5, encodeHeader(hdr)));
  }
  if (frame.payloadEncoding !== undefined) {
    parts.push(...encodeStringField(6, frame.payloadEncoding));
  }
  if (frame.payloadType !== undefined) {
    parts.push(...encodeStringField(7, frame.payloadType));
  }
  if (frame.payload !== undefined) {
    parts.push(...encodeBytesField(8, frame.payload));
  }
  if (frame.logIdNew !== undefined) {
    parts.push(...encodeStringField(9, frame.logIdNew));
  }
  return concatUint8Arrays(parts);
}

function applyVarintField(frame: FeishuProtoFrame, fieldNum: number, value: bigint): void {
  switch (fieldNum) {
    case 1:
      frame.seqId = value;
      return;
    case 2:
      frame.logId = value;
      return;
    case 3:
      frame.service = Number(BigInt.asIntN(32, value));
      return;
    case 4:
      frame.method = Number(BigInt.asIntN(32, value));
      return;
    default:
      return;
  }
}

function applyBytesField(frame: FeishuProtoFrame, fieldNum: number, bytes: Uint8Array): void {
  switch (fieldNum) {
    case 5:
      frame.headers.push(decodeHeader(bytes));
      return;
    case 6:
      frame.payloadEncoding = utf8Decoder.decode(bytes);
      return;
    case 7:
      frame.payloadType = utf8Decoder.decode(bytes);
      return;
    case 8:
      frame.payload = Uint8Array.from(bytes);
      return;
    case 9:
      frame.logIdNew = utf8Decoder.decode(bytes);
      return;
    default:
      return;
  }
}

function applyDecodedFrameField(
  frame: FeishuProtoFrame,
  buf: Uint8Array,
  fieldNum: number,
  wireType: number,
  offset: number,
): number {
  if (wireType === 0 && fieldNum >= 1 && fieldNum <= 4) {
    const v = readVarint(buf, offset);
    applyVarintField(frame, fieldNum, v.value);
    return v.offset;
  }
  if (wireType === 2 && fieldNum >= 5 && fieldNum <= 9) {
    const ld = readLengthDelimited(buf, offset);
    applyBytesField(frame, fieldNum, ld.bytes);
    return ld.offset;
  }
  return skipWireField(buf, offset, wireType);
}

/** Decodes a proto2 binary `pbbp2.Frame`, safely skipping unknown wire fields. */
export function decodeFeishuFrame(buf: Uint8Array): FeishuProtoFrame {
  const frame: FeishuProtoFrame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
  };
  let offset = 0;
  while (offset < buf.length) {
    const tagRes = readVarint(buf, offset);
    const fieldNum = Number(tagRes.value >> 3n);
    const wireType = Number(tagRes.value & 7n);
    offset = applyDecodedFrameField(frame, buf, fieldNum, wireType, tagRes.offset);
  }
  return frame;
}

/** Looks up a header value by key (exact match first, then case-insensitive fallback). */
export function getFrameHeader(
  headers: readonly FeishuProtoHeader[],
  key: string,
): string | undefined {
  for (const h of headers) {
    if (h.key === key) return h.value;
  }
  const lower = key.toLowerCase();
  for (const h of headers) {
    if (h.key.toLowerCase() === lower) return h.value;
  }
  return undefined;
}

/** Builds a binary CONTROL `ping` frame (`method = 0`) for the given Feishu `service_id`. */
export function buildFeishuPingFrame(serviceId: number, seqId: bigint | number = 0n): Uint8Array {
  return encodeFeishuFrame({
    seqId,
    logId: 0n,
    service: serviceId,
    method: FEISHU_FRAME_METHOD_CONTROL,
    headers: [{ key: "type", value: "ping" }],
  });
}

/** Builds a binary DATA ACK frame (`method = 1`) mirroring inbound IDs/headers plus `biz_rt`. */
export function buildFeishuDataAckFrame(
  inboundFrame: FeishuProtoFrame,
  responsePayload?: Record<string, unknown>,
  bizRtMs = 0,
): Uint8Array {
  const headers: FeishuProtoHeader[] = inboundFrame.headers.filter(
    (h) => h.key.toLowerCase() !== "biz_rt",
  );
  headers.push({ key: "biz_rt", value: String(Math.max(0, Math.round(bizRtMs))) });
  const body = { code: 200, ...(responsePayload ?? {}) };
  return encodeFeishuFrame({
    seqId: inboundFrame.seqId,
    logId: inboundFrame.logId,
    service: inboundFrame.service,
    method: FEISHU_FRAME_METHOD_DATA,
    headers,
    ...(inboundFrame.payloadEncoding !== undefined
      ? { payloadEncoding: inboundFrame.payloadEncoding }
      : {}),
    ...(inboundFrame.payloadType !== undefined ? { payloadType: inboundFrame.payloadType } : {}),
    payload: utf8Encoder.encode(JSON.stringify(body)),
    ...(inboundFrame.logIdNew !== undefined ? { logIdNew: inboundFrame.logIdNew } : {}),
  });
}

interface ChunkEntry {
  parts: Array<Uint8Array | undefined>;
  received: number;
  createdAtMs: number;
}

/** Reassembles multi-chunk Feishu binary WS payloads keyed by `message_id` (`sum`, `seq`). */
export class FeishuChunkAssembler {
  private readonly entries = new Map<string, ChunkEntry>();

  constructor(private readonly ttlMs = DEFAULT_CHUNK_TTL_MS) {}

  prune(nowMs = Date.now()): void {
    for (const [id, entry] of this.entries.entries()) {
      if (nowMs - entry.createdAtMs > this.ttlMs) {
        this.entries.delete(id);
      }
    }
  }

  clear(): void {
    this.entries.clear();
  }

  /**
   * Accepts an inbound frame and returns the complete payload bytes once all chunks arrive,
   * or `null` if more chunks are still pending.
   */
  push(frame: FeishuProtoFrame, nowMs = Date.now()): Uint8Array | null {
    const payload = frame.payload ?? new Uint8Array(0);
    const sumRaw = Number(getFrameHeader(frame.headers, "sum") ?? "1");
    const sum = Number.isInteger(sumRaw) && sumRaw > 1 && sumRaw <= MAX_CHUNK_SUM ? sumRaw : 1;
    const messageId = getFrameHeader(frame.headers, "message_id");
    if (sum <= 1 || !messageId) {
      return payload;
    }

    const seqRaw = Number(getFrameHeader(frame.headers, "seq") ?? "0");
    if (!Number.isInteger(seqRaw) || seqRaw < 0 || seqRaw >= sum) {
      return null;
    }

    this.prune(nowMs);
    let entry = this.entries.get(messageId);
    if (!entry || entry.parts.length !== sum) {
      if (this.entries.size >= MAX_CHUNK_GROUPS) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey !== undefined) this.entries.delete(oldestKey);
      }
      entry = { parts: new Array<Uint8Array | undefined>(sum), received: 0, createdAtMs: nowMs };
      this.entries.set(messageId, entry);
    }

    if (entry.parts[seqRaw] === undefined) {
      entry.received += 1;
    }
    entry.parts[seqRaw] = payload;
    if (entry.received < sum) {
      return null;
    }

    this.entries.delete(messageId);
    return concatUint8Arrays(entry.parts as Uint8Array[]);
  }
}

const APPROVAL_CB_RE = /^(?:world_appr:)?(approve|reject|confirm):([A-Za-z0-9_-]+)(?::v(\d+))?$/i;
const QUESTION_CB_RE = /^wask:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/;

/** Parses Feishu `service_id` integer query parameter from a `/callback/ws/endpoint` WS URL. */
export function parseServiceIdFromWsUrl(wsUrl: string): number {
  try {
    const raw = new URL(wsUrl).searchParams.get("service_id");
    if (!raw) return 0;
    const num = Number(raw);
    return Number.isInteger(num) && num > 0 ? num : 0;
  } catch {
    return 0;
  }
}

/** Converts incoming WebSocket binary data (`Buffer`, `ArrayBuffer`, `Uint8Array`, `Blob`) to `Uint8Array`. */
export async function rawWsDataToBytes(rawData: unknown): Promise<Uint8Array | null> {
  if (Buffer.isBuffer(rawData)) return rawData;
  if (rawData instanceof Uint8Array) return rawData;
  if (rawData instanceof ArrayBuffer) return new Uint8Array(rawData);
  if (ArrayBuffer.isView(rawData)) {
    return new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength);
  }
  if (typeof Blob !== "undefined" && rawData instanceof Blob) {
    return new Uint8Array(await rawData.arrayBuffer());
  }
  return null;
}

/** Enriches a Feishu `card.action.trigger` `action.value` object with parsed approval/question/stop fields. */
export function enrichCardActionValue(rawValue: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rawValue };
  const rawCb =
    typeof out.callbackData === "string" && out.callbackData.trim()
      ? out.callbackData.trim()
      : typeof out.data === "string" && out.data.trim()
        ? out.data.trim()
        : "";
  if (!rawCb) return out;
  if (typeof out.callbackData !== "string" || !out.callbackData.trim()) {
    out.callbackData = rawCb;
  }
  const appr = APPROVAL_CB_RE.exec(rawCb);
  if (appr) {
    if (typeof out.approvalId !== "string" || !out.approvalId.trim()) out.approvalId = appr[2]!;
    if (typeof out.decision !== "string" && typeof out.action !== "string") {
      out.decision = appr[1]!.toLowerCase() === "reject" ? "reject" : "approve";
    }
    if (out.viewVersion === undefined && appr[3]) out.viewVersion = Number(appr[3]);
    return out;
  }
  const ask = QUESTION_CB_RE.exec(rawCb);
  if (ask) {
    if (typeof out.questionId !== "string" || !out.questionId.trim()) out.questionId = ask[1]!;
    if (typeof out.optionId !== "string" || !out.optionId.trim()) out.optionId = ask[2]!;
    return out;
  }
  if (rawCb.startsWith("wstop:")) {
    if (typeof out.kind !== "string" || !out.kind.trim()) out.kind = "stop";
    const token = rawCb.slice("wstop:".length).trim();
    if (token && (typeof out.stopToken !== "string" || !out.stopToken.trim())) {
      out.stopToken = token;
    }
  }
  return out;
}

export interface FeishuCardActionInbound {
  scopeKey: string;
  interactionId?: string;
  openChatId?: string;
  openMessageId?: string;
  callbackData?: string;
  chatKind: "private" | "group";
  frame: Record<string, unknown>;
}

/** Normalizes a Feishu `card.action.trigger` event into an inbound payload envelope. */
export function buildFeishuCardActionPayload(args: {
  botId: string;
  appId: string;
  header: Record<string, unknown>;
  event: Record<string, unknown>;
}): FeishuCardActionInbound {
  const { botId, appId, header, event } = args;
  const pick = (...vals: unknown[]): string | undefined => {
    for (const v of vals) {
      if (typeof v === "string" && v.trim() !== "") return v.trim();
    }
    return undefined;
  };
  const asObj = (v: unknown): Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

  const context = asObj(event.context);
  const operator = asObj(event.operator);
  const action = asObj(event.action);
  const enrichedValue = enrichCardActionValue(asObj(action.value));

  const openChatId = pick(context.open_chat_id, event.open_chat_id, enrichedValue.chatId);
  const openMessageId = pick(
    context.open_message_id,
    event.open_message_id,
    enrichedValue.openMessageId,
    enrichedValue.messageId,
  );
  const operatorOpenId = pick(operator.open_id, operator.user_id, event.open_id);
  const rawScopeKey = pick(enrichedValue.scopeKey);
  const chatKind: "private" | "group" =
    enrichedValue.chatKind === "private" || rawScopeKey?.includes("/private/") ? "private" : "group";
  const scopeKey =
    rawScopeKey ??
    (openChatId ? `feishu/${botId}/${chatKind}/${openChatId}` : `feishu/${botId}`);
  const interactionId = pick(header.event_id, enrichedValue.interactionId, event.token);
  const callbackData = pick(enrichedValue.callbackData, enrichedValue.data);

  const finalValue: Record<string, unknown> = {
    ...enrichedValue,
    scopeKey,
    chatKind,
    ...(openChatId ? { openChatId } : {}),
    ...(openMessageId ? { openMessageId } : {}),
    ...(callbackData ? { callbackData } : {}),
  };

  return {
    scopeKey,
    ...(interactionId ? { interactionId } : {}),
    ...(openChatId ? { openChatId } : {}),
    ...(openMessageId ? { openMessageId } : {}),
    ...(callbackData ? { callbackData } : {}),
    chatKind,
    frame: {
      header: { ...header, app_id: pick(header.app_id) ?? appId, event_type: "card.action.trigger" },
      event: {
        ...event,
        ...(openChatId ? { open_chat_id: openChatId } : {}),
        ...(openMessageId ? { open_message_id: openMessageId } : {}),
        context: {
          ...context,
          ...(openChatId ? { open_chat_id: openChatId } : {}),
          ...(openMessageId ? { open_message_id: openMessageId } : {}),
        },
        operator: { ...operator, ...(operatorOpenId ? { open_id: operatorOpenId } : {}) },
        action: { ...action, value: finalValue },
      },
    },
  };
}
