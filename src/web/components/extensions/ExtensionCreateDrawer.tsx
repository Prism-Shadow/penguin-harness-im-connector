/**
 * Right-side `Drawer` for creating a World extension:
 * - Top section: curated ready-to-use extension packs (`精选扩展包（3 秒一键启用）`)
 * - Middle section: 4 lightweight single-file starter template rows
 * - Bottom section: minimal 3-field custom extension form (`名称` / `作用范围` / `标题`),
 *   folding `受限模式` switch and optional description inside default-closed `高级选项`.
 */
import { useEffect, useMemo, useState } from "react";
import {
  Button,
  CollapsibleSection,
  Drawer,
  Field,
  InfoPopover,
  Input,
  ListRow,
  PrefRow,
  RuledSection,
  Select,
  Switch,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldBindingRecord,
  WorldExtensionMode,
  WorldExtensionPackInfo,
  WorldExtensionRecord,
  WorldExtensionTemplateInfo,
  WorldScopeNode,
} from "../../../shared/vocabulary.js";
import { createWorldExtension, listWorldExtensions } from "../../api-extensions";
import { buildScopeSelectOptions } from "../filter-preset-meta";
import { CuratedPacksSection } from "./CuratedPacksSection";
import { ExtensionImportSection } from "./ExtensionImportSection";
import {
  DEFAULT_WORLD_EXTENSION_TEMPLATES,
  extractExactExtensionError,
  resolveEffectiveExtensionTemplates,
} from "./extension-helpers";

export interface ExtensionCreateDrawerProps {
  open: boolean;
  bindings: readonly WorldBindingRecord[];
  scopes: readonly WorldScopeNode[];
  defaultScopeKey: string;
  initialPacks?: readonly WorldExtensionPackInfo[];
  initialTemplates?: readonly WorldExtensionTemplateInfo[];
  busy?: boolean;
  onCreated: (extension: WorldExtensionRecord) => void;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}

function buildStarterSource(name: string, title: string, description: string): string {
  const safeTitle = (title.trim() || name).replace(/"/g, '\\"');
  const safeDesc = (description.trim() || "自定义群聊扩展插件").replace(/"/g, '\\"');
  return [
    "export const manifest = {",
    `  name: "${name}",`,
    `  title: "${safeTitle}",`,
    '  version: "1.0.0",',
    `  description: "${safeDesc}",`,
    '  hooks: ["onCommand"],',
    "  commands: [",
    `    { name: "${name}", description: "${safeDesc}", permission: "anyone" },`,
    "  ],",
    "};",
    "",
    "export async function onCommand(ctx) {",
    '  return { action: "reply", text: `已收到指令 /${ctx.command?.name ?? ""}` };',
    "}",
    "",
  ].join("\n");
}

function useExtensionTemplates(
  open: boolean,
  initialTemplates?: readonly WorldExtensionTemplateInfo[],
): readonly WorldExtensionTemplateInfo[] {
  const [templates, setTemplates] = useState<readonly WorldExtensionTemplateInfo[]>(() =>
    resolveEffectiveExtensionTemplates(initialTemplates),
  );

  useEffect(() => {
    if (!open || initialTemplates?.length) return;
    let alive = true;
    void listWorldExtensions()
      .then((res) => {
        if (alive) setTemplates(resolveEffectiveExtensionTemplates(res?.templates));
      })
      .catch(() => {
        if (alive) setTemplates(DEFAULT_WORLD_EXTENSION_TEMPLATES);
      });
    return () => {
      alive = false;
    };
  }, [open, initialTemplates]);

  return templates;
}

function ExtensionTemplatesList({
  templates,
  creatingTemplateId,
  disabled,
  onSelectTemplate,
}: {
  templates: readonly WorldExtensionTemplateInfo[];
  creatingTemplateId: string | null;
  disabled: boolean;
  onSelectTemplate: (tpl: WorldExtensionTemplateInfo) => void;
}) {
  return (
    <RuledSection
      title="模板快速创建"
      count={templates.length}
      level={3}
      info="一键实例化常用群聊玩法模板，创建后自动打开源码编辑与试跑工作台。"
    >
      <div className="divide-y divide-line-muted">
        {templates.map((tpl) => {
          const creating = creatingTemplateId === tpl.id;
          return (
            <ListRow
              key={tpl.id}
              title={tpl.title}
              description={tpl.description}
              meta={tpl.sampleTrigger}
              trailing={
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={disabled}
                  onClick={() => onSelectTemplate(tpl)}
                >
                  {creating ? "创建中…" : "使用"}
                </Button>
              }
            />
          );
        })}
      </div>
    </RuledSection>
  );
}

function ExtensionCustomForm({
  name,
  effectiveScope,
  scopeOptions,
  title,
  description,
  restrictedMode,
  disabled,
  onNameChange,
  onScopeKeyChange,
  onTitleChange,
  onDescriptionChange,
  onRestrictedModeChange,
}: {
  name: string;
  effectiveScope: string;
  scopeOptions: readonly { value: string; label: string }[];
  title: string;
  description: string;
  restrictedMode: boolean;
  disabled: boolean;
  onNameChange: (value: string) => void;
  onScopeKeyChange: (value: string) => void;
  onTitleChange: (value: string) => void;
  onDescriptionChange: (value: string) => void;
  onRestrictedModeChange: (checked: boolean) => void;
}) {
  return (
    <RuledSection title="自定义插件" level={3}>
      <div className="space-y-3">
        <Field label="名称" hint="字母、数字、连字符或下划线，如 group-weather">
          <Input
            aria-label="插件名称"
            size="sm"
            value={name}
            disabled={disabled}
            placeholder="例如：group-weather"
            onChange={(e) => onNameChange(e.target.value)}
          />
        </Field>

        <Field label="作用范围">
          <Select
            aria-label="作用范围"
            size="sm"
            value={effectiveScope}
            disabled={disabled}
            onChange={(e) => onScopeKeyChange(e.target.value)}
          >
            <option value="*">全局（所有群聊与私聊）</option>
            {scopeOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>
        </Field>

        <Field label="标题">
          <Input
            aria-label="插件标题"
            size="sm"
            value={title}
            disabled={disabled}
            placeholder="例如：群天气查询"
            onChange={(e) => onTitleChange(e.target.value)}
          />
        </Field>

        <CollapsibleSection title="高级选项" defaultOpen={false}>
          <div className="space-y-3 p-3">
            <PrefRow
              label="受限模式"
              info={
                <InfoPopover label="受限模式说明">
                  标准模式允许插件在宿主机执行本地命令和常规 Node API；受限模式仅开放纯计算、KV 存储和受控 HTTP 白名单，适合低信任脚本。
                </InfoPopover>
              }
            >
              <Switch
                aria-label="受限模式"
                checked={restrictedMode}
                disabled={disabled}
                onChange={onRestrictedModeChange}
              />
            </PrefRow>

            <Field label="简介（可选）">
              <Input
                aria-label="插件简介"
                size="sm"
                value={description}
                disabled={disabled}
                placeholder="一句话说明插件用途"
                onChange={(e) => onDescriptionChange(e.target.value)}
              />
            </Field>
          </div>
        </CollapsibleSection>
      </div>
    </RuledSection>
  );
}

export function ExtensionCreateDrawer({
  open,
  bindings,
  scopes,
  defaultScopeKey,
  initialPacks,
  initialTemplates,
  busy = false,
  onCreated,
  onRefresh,
  onClose,
}: ExtensionCreateDrawerProps) {
  const templates = useExtensionTemplates(open, initialTemplates);
  const [creatingTemplateId, setCreatingTemplateId] = useState<string | null>(null);
  const [savingCustom, setSavingCustom] = useState(false);

  const [name, setName] = useState("");
  const [scopeKey, setScopeKey] = useState(defaultScopeKey || "*");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [restrictedMode, setRestrictedMode] = useState(false);

  useEffect(() => {
    setScopeKey(defaultScopeKey || "*");
  }, [defaultScopeKey, open]);

  const scopeOptions = useMemo(() => buildScopeSelectOptions(bindings, scopes), [bindings, scopes]);
  const effectiveScope = scopeKey.trim() || defaultScopeKey || "*";
  const controlsDisabled = busy || creatingTemplateId !== null || savingCustom;

  const handleCreateTemplate = async (tpl: WorldExtensionTemplateInfo) => {
    setCreatingTemplateId(tpl.id);
    try {
      const res = await createWorldExtension({
        name: tpl.name,
        templateId: tpl.id,
        scopeKey: effectiveScope,
        title: tpl.title,
        description: tpl.description,
        enabled: true,
        source: "template",
      });
      toastSuccess(`已创建扩展「${res.extension.title || res.extension.name}」`);
      await onRefresh();
      onCreated(res.extension);
    } catch (err) {
      toastError(extractExactExtensionError(err, "创建模板扩展失败，请稍后重试。"));
    } finally {
      setCreatingTemplateId(null);
    }
  };

  const handleCreateCustom = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      toastError("请先填写插件名称。");
      return;
    }
    setSavingCustom(true);
    try {
      const mode: WorldExtensionMode = restrictedMode ? "restricted" : "standard";
      const res = await createWorldExtension({
        name: trimmedName,
        scopeKey: effectiveScope,
        title: title.trim() || trimmedName,
        description: description.trim() || undefined,
        mode,
        enabled: true,
        source: "local",
        sourceCode: buildStarterSource(trimmedName, title, description),
      });
      setName("");
      setTitle("");
      setDescription("");
      setRestrictedMode(false);
      toastSuccess(`已创建扩展「${res.extension.title || res.extension.name}」`);
      await onRefresh();
      onCreated(res.extension);
    } catch (err) {
      toastError(extractExactExtensionError(err, "创建自定义扩展失败，请稍后重试。"));
    } finally {
      setSavingCustom(false);
    }
  };

  return (
    <Drawer
      open={open}
      side="right"
      title="新建扩展插件"
      widthClass="max-w-lg"
      onClose={onClose}
    >
      <div className="space-y-6 p-4">
        <CuratedPacksSection
          open={open}
          scopeKey={effectiveScope}
          initialPacks={initialPacks}
          disabled={controlsDisabled}
          onInstalled={onCreated}
          onRefresh={onRefresh}
        />

        <ExtensionImportSection
          scopes={scopes}
          disabled={controlsDisabled}
          defaultOpen={true}
          onImported={onCreated}
          onRefresh={onRefresh}
        />

        <ExtensionTemplatesList
          templates={templates}
          creatingTemplateId={creatingTemplateId}
          disabled={controlsDisabled}
          onSelectTemplate={(tpl) => void handleCreateTemplate(tpl)}
        />

        <ExtensionCustomForm
          name={name}
          effectiveScope={effectiveScope}
          scopeOptions={scopeOptions}
          title={title}
          description={description}
          restrictedMode={restrictedMode}
          disabled={controlsDisabled}
          onNameChange={setName}
          onScopeKeyChange={setScopeKey}
          onTitleChange={setTitle}
          onDescriptionChange={setDescription}
          onRestrictedModeChange={setRestrictedMode}
        />

        <div className="flex justify-end gap-2 border-t border-line-muted pt-4">
          <Button variant="secondary" size="sm" disabled={controlsDisabled} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={controlsDisabled || !name.trim()}
            onClick={() => void handleCreateCustom()}
          >
            {savingCustom ? "创建中…" : "创建并编辑"}
          </Button>
        </div>
      </div>
    </Drawer>
  );
}
