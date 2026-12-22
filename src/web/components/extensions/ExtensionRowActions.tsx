/**
 * Narrow-dock-friendly row actions for `ExtensionsTable`:
 * Keeps at most 2 concise primary actions (`编辑` + `试跑`) inline and moves secondary
 * actions (`配置`, `重载`, `停用/启用`, `删除`) into a native portaled `Dropdown` + `Menu`.
 */
import { useState } from "react";
import {
  Button,
  Dropdown,
  GlyphIcon,
  ICONS,
  Menu,
  MenuItem,
  MenuSeparator,
  TextAction,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type { WorldExtensionRecord } from "../../../shared/vocabulary.js";
import {
  downloadWorldExtensionExport,
  type WorldExtensionExportFormat,
} from "../../api-extensions";
import { extractExactExtensionError } from "./extension-helpers";
import type { ExtensionWorkbenchTab } from "./ExtensionWorkbenchDrawer";

export interface ExtensionRowActionsProps {
  extension: WorldExtensionRecord;
  disabled: boolean;
  defaultMenuOpen?: boolean;
  onOpenWorkbench: (ext: WorldExtensionRecord, tab: ExtensionWorkbenchTab) => void;
  onReload: (name: string) => void;
  onToggleEnabled: (ext: WorldExtensionRecord) => void;
  onExport?: (name: string, format: WorldExtensionExportFormat) => void;
  onRequestDelete: (name: string) => void;
}

export function ExtensionRowActions({
  extension,
  disabled,
  defaultMenuOpen = false,
  onOpenWorkbench,
  onReload,
  onToggleEnabled,
  onExport,
  onRequestDelete,
}: ExtensionRowActionsProps) {
  const [menuOpen, setMenuOpen] = useState(defaultMenuOpen);
  const displayName = extension.title || extension.name;

  const triggerExport = (format: WorldExtensionExportFormat) => {
    setMenuOpen(false);
    if (onExport) {
      onExport(extension.name, format);
      return;
    }
    void downloadWorldExtensionExport(extension.name, format)
      .then(() => toastSuccess("已导出分享包（不含聊天记录与凭据）"))
      .catch((err) => toastError(extractExactExtensionError(err, `导出扩展「${extension.name}」失败。`)));
  };

  return (
    <span className="inline-flex items-center gap-2">
      <TextAction disabled={disabled} onClick={() => onOpenWorkbench(extension, "source")}>
        编辑
      </TextAction>
      <TextAction disabled={disabled} onClick={() => onOpenWorkbench(extension, "dryrun")}>
        试跑
      </TextAction>
      <Dropdown
        open={menuOpen}
        setOpen={setMenuOpen}
        portal={{ direction: "down", align: "right" }}
        menuClass="w-48"
        button={
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-label={`更多操作：${displayName}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((prev) => !prev)}
          >
            <GlyphIcon d={ICONS.ellipsis} size={14} />
          </Button>
        }
      >
        <Menu label={`更多操作：${displayName}`} density="sm">
          <MenuItem
            label="配置"
            onSelect={() => {
              setMenuOpen(false);
              onOpenWorkbench(extension, "config");
            }}
          />
          <MenuItem
            label="重载"
            onSelect={() => {
              setMenuOpen(false);
              onReload(extension.name);
            }}
          />
          <MenuItem
            label={extension.enabled ? "停用" : "启用"}
            onSelect={() => {
              setMenuOpen(false);
              onToggleEnabled(extension);
            }}
          />
          <MenuSeparator />
          <MenuItem
            label="导出分享包 (.wext.json)"
            onSelect={() => triggerExport("json")}
          />
          <MenuItem
            label="导出压缩包 (.zip)"
            onSelect={() => triggerExport("zip")}
          />
          <MenuSeparator />
          <MenuItem
            label="删除"
            danger
            onSelect={() => {
              setMenuOpen(false);
              onRequestDelete(extension.name);
            }}
          />
        </Menu>
      </Dropdown>
    </span>
  );
}
