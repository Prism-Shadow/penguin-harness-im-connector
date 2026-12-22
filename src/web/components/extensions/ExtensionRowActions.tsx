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
} from "@prismshadow/penguin-ui";
import type { WorldExtensionRecord } from "../../../shared/vocabulary.js";
import type { ExtensionWorkbenchTab } from "./ExtensionWorkbenchDrawer";

export interface ExtensionRowActionsProps {
  extension: WorldExtensionRecord;
  disabled: boolean;
  defaultMenuOpen?: boolean;
  onOpenWorkbench: (ext: WorldExtensionRecord, tab: ExtensionWorkbenchTab) => void;
  onReload: (name: string) => void;
  onToggleEnabled: (ext: WorldExtensionRecord) => void;
  onRequestDelete: (name: string) => void;
}

export function ExtensionRowActions({
  extension,
  disabled,
  defaultMenuOpen = false,
  onOpenWorkbench,
  onReload,
  onToggleEnabled,
  onRequestDelete,
}: ExtensionRowActionsProps) {
  const [menuOpen, setMenuOpen] = useState(defaultMenuOpen);
  const hasConfig = (extension.manifest?.configSchema?.length ?? 0) > 0;
  const displayName = extension.title || extension.name;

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
        menuClass="w-36"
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
          {hasConfig && (
            <MenuItem
              label="配置"
              onSelect={() => {
                setMenuOpen(false);
                onOpenWorkbench(extension, "config");
              }}
            />
          )}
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
