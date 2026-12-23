/**
 * Pure draft/validation helpers for `ExtensionConfigTab`.
 */
import type { WorldExtensionConfigField } from "../../../shared/vocabulary.js";
import type { WorldExtensionConfigScopeItem } from "../../api-extensions";
import { formatStringListInput, parseStringListInput } from "./extension-helpers";

export type ExtensionConfigDraft = Record<string, string | boolean>;

/** Extracts the normalized `scopeKey` string from either a raw scope string or config entry. */
export function extractConfigScopeKey(item: WorldExtensionConfigScopeItem): string {
  return typeof item === "string" ? item : item.scopeKey;
}

/** Converts one schema field's effective/default value into controlled form draft state. */
function resolveDraftFieldValue(
  field: WorldExtensionConfigField,
  effective: Readonly<Record<string, unknown>>,
): string | boolean {
  const raw = effective[field.key] !== undefined ? effective[field.key] : field.default;
  switch (field.type) {
    case "boolean":
      return Boolean(raw);
    case "string_list":
      return formatStringListInput(raw);
    case "number":
      return raw === undefined || raw === null ? "" : String(raw);
    case "select": {
      const str = raw === undefined || raw === null ? "" : String(raw);
      return str || field.options?.[0] || "";
    }
    default:
      return raw === undefined || raw === null ? "" : String(raw);
  }
}

/** Builds initial form draft values for all declared schema fields. */
export function buildExtensionConfigDraft(
  schema: readonly WorldExtensionConfigField[],
  effective: Readonly<Record<string, unknown>>,
): ExtensionConfigDraft {
  const next: ExtensionConfigDraft = {};
  for (const field of schema) {
    next[field.key] = resolveDraftFieldValue(field, effective);
  }
  return next;
}

function validateNumberField(
  field: WorldExtensionConfigField,
  raw: string | boolean | undefined,
): { value?: number; error?: string } {
  const label = field.label || field.key;
  const text = String(raw ?? "").trim();
  if (!text) {
    if (typeof field.default === "number") return { value: field.default };
    return { error: `「${label}」请填写有效数字。` };
  }
  const num = Number(text);
  if (!Number.isFinite(num)) return { error: `「${label}」必须为合法数字。` };
  if (field.min !== undefined && num < field.min) {
    return { error: `「${label}」不能小于 ${field.min}。` };
  }
  if (field.max !== undefined && num > field.max) {
    return { error: `「${label}」不能大于 ${field.max}。` };
  }
  return { value: num };
}

/** Validates and converts form draft values into a typed JSON config object for `PATCH /config`. */
export function buildExtensionConfigPayload(
  schema: readonly WorldExtensionConfigField[],
  draft: ExtensionConfigDraft,
): { payload: Record<string, unknown>; error?: string } {
  const payload: Record<string, unknown> = {};
  for (const field of schema) {
    const raw = draft[field.key];
    switch (field.type) {
      case "boolean":
        payload[field.key] = Boolean(raw);
        break;
      case "number": {
        const res = validateNumberField(field, raw);
        if (res.error) return { payload, error: res.error };
        payload[field.key] = res.value;
        break;
      }
      case "string_list":
        payload[field.key] = parseStringListInput(String(raw ?? ""));
        break;
      default:
        payload[field.key] = String(raw ?? "");
        break;
    }
  }
  return { payload };
}

/** Formats an optional secondary hint combining field description and numeric bounds. */
export function formatConfigFieldHint(field: WorldExtensionConfigField): string | undefined {
  const parts: string[] = [];
  if (field.description?.trim()) parts.push(field.description.trim());
  if (field.type === "number" && (field.min !== undefined || field.max !== undefined)) {
    const lo = field.min !== undefined ? String(field.min) : "−∞";
    const hi = field.max !== undefined ? String(field.max) : "+∞";
    parts.push(`范围 ${lo}–${hi}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}
