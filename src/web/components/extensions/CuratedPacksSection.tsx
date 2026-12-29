/**
 * Top `RuledSection` of `ExtensionCreateDrawer`:
 * Curated ready-to-use World extension packs (`GET /api/world/extensions/packs`)
 * with one-click enable (`POST /api/world/extensions/packs/:packId/install`).
 */
import { useEffect, useState } from "react";
import {
  Badge,
  Button,
  Dot,
  EmptyState,
  ListRow,
  Notice,
  RuledSection,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldExtensionPackInfo,
  WorldExtensionRecord,
} from "../../../shared/vocabulary.js";
import {
  fetchWorldExtensionPacks,
  installWorldExtensionPack,
} from "../../api-extensions";
import {
  EXTENSION_HOOK_LABELS,
  extractExactExtensionError,
} from "./extension-helpers";

export interface CuratedPacksSectionProps {
  open: boolean;
  scopeKey: string;
  initialPacks?: readonly WorldExtensionPackInfo[];
  disabled: boolean;
  onInstalled: (extension: WorldExtensionRecord) => void;
  onRefresh: () => Promise<void>;
}

function formatPackMeta(pack: WorldExtensionPackInfo): string {
  const parts: string[] = [];
  if (pack.commands.length > 0) {
    const cmds = pack.commands.slice(0, 3).map((c) => (c.startsWith("/") ? c : `/${c}`));
    const suffix = pack.commands.length > 3 ? ` +${pack.commands.length - 3}` : "";
    parts.push(`${cmds.join(" · ")}${suffix}`);
  }
  const hookLabels = pack.hooks
    .filter((h) => !(h === "onCommand" && pack.commands.length > 0))
    .map((h) => EXTENSION_HOOK_LABELS[h] ?? h);
  for (const label of hookLabels) {
    if (!parts.includes(label)) parts.push(label);
  }
  return parts.join(" · ") || (pack.packageKind === "directory" ? "扩展包" : "单文件插件");
}

function renderPackTrailing(
  pack: WorldExtensionPackInfo,
  installingId: string | null,
  disabled: boolean,
  onInstall: (pack: WorldExtensionPackInfo) => void,
) {
  if (pack.installed) {
    const isEnabled = pack.enabled !== false;
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-fg-muted">
        <Dot tone={isEnabled ? "success" : "neutral"} />
        <span>{isEnabled ? "已启用" : "已安装"}</span>
      </span>
    );
  }
  const installing = installingId === pack.id;
  return (
    <Button
      variant="primary"
      size="sm"
      disabled={disabled || installingId !== null}
      onClick={() => onInstall(pack)}
    >
      {installing ? "启用中…" : "一键启用"}
    </Button>
  );
}

export function CuratedPacksSection({
  open,
  scopeKey,
  initialPacks,
  disabled,
  onInstalled,
  onRefresh,
}: CuratedPacksSectionProps) {
  const [packs, setPacks] = useState<WorldExtensionPackInfo[]>(() =>
    initialPacks ? [...initialPacks] : [],
  );
  const [loading, setLoading] = useState(!initialPacks && open);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!open || initialPacks) return;
    let alive = true;
    setLoading(true);
    setErrorText(null);
    void fetchWorldExtensionPacks()
      .then((res) => {
        if (alive) setPacks(Array.isArray(res?.packs) ? res.packs : []);
      })
      .catch((err) => {
        if (alive) {
          setErrorText(extractExactExtensionError(err, "加载精选扩展包列表失败。"));
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, initialPacks]);

  const handleInstall = async (pack: WorldExtensionPackInfo) => {
    setInstallingId(pack.id);
    setErrorText(null);
    try {
      const res = await installWorldExtensionPack(pack.id, { scopeKey });
      setPacks((prev) =>
        prev.map((item) =>
          item.id === pack.id
            ? { ...item, installed: true, enabled: res.extension?.enabled ?? true }
            : item,
        ),
      );
      toastSuccess(
        res.alreadyInstalled
          ? `精选扩展包「${pack.title}」已安装`
          : `已启用精选扩展包「${pack.title}」`,
      );
      await onRefresh();
      if (res.extension) onInstalled(res.extension);
    } catch (err) {
      const msg = extractExactExtensionError(err, `启用扩展包「${pack.title}」失败。`);
      setErrorText(msg);
      toastError(msg);
    } finally {
      setInstallingId(null);
    }
  };

  if (!loading && !errorText && packs.length === 0) {
    return null;
  }

  return (
    <RuledSection
      title="精选扩展包（3 秒一键启用）"
      count={packs.length}
      level={3}
      info="官方预置的开箱即用扩展包，点击即可自动安装、启用并接入当前作用范围。"
    >
      {errorText && (
        <div className="mb-2">
          <Notice tone="danger">{errorText}</Notice>
        </div>
      )}
      {loading && packs.length === 0 ? (
        <div className="py-3 text-xs text-fg-muted">正在加载精选扩展包…</div>
      ) : packs.length === 0 ? (
        <EmptyState
          title="暂无可用精选扩展包"
          description="可在下方使用轻量模板或空白自定义表单创建插件。"
        />
      ) : (
        <div className="divide-y divide-line-muted" data-testid="curated-extension-packs">
          {packs.map((pack) => (
            <ListRow
              key={pack.id}
              title={pack.title}
              titleTrail={
                <Badge tone="neutral" size="sm">
                  {pack.packageKind === "directory" ? "扩展包" : "单文件"}
                </Badge>
              }
              description={pack.description}
              meta={formatPackMeta(pack)}
              trailing={renderPackTrailing(pack, installingId, disabled, (p) => {
                void handleInstall(p);
              })}
            />
          ))}
        </div>
      )}
    </RuledSection>
  );
}
