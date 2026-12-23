/**
 * Modal editor for creating a new space binding rule OR editing an existing one.
 * Built with Penguin native `Modal`, `SettingsGroup`, `PrefRow`, `Field`, `Select`, `Input`, `KeyValue`.
 */
import { useEffect, useMemo, useState } from "react";
import {
  Button, CollapsibleSection, Field, Input, KeyValue, KeyValueRow,
  Modal, Notice, PrefRow, Select, SettingsGroup, TextAction,
} from "@prismshadow/penguin-ui";
import type {
  WorldBindingRecord, WorldChatKind, WorldOverviewResponse, WorldPlatform,
} from "../../../shared/vocabulary.js";
import type { CreateWorldBindingPayload, PatchWorldBindingPayload } from "../../api";
import {
  BINDING_PLATFORM_LABELS,
  BindingBehaviorControls,
  resolveBindingIsolation,
  triggerChoiceOf,
  type InboundTriggerChoice,
} from "./BindingRowControls";

const PLATFORM_CHAT_ID_PLACEHOLDERS: Readonly<Record<WorldPlatform, string>> = {
  qq: "group_openid / user_openid",
  feishu: "oc_a1b2c3d4...（飞书 chat_id）",
  telegram: "-1001234567890",
  discord: "123456789012345678",
  wechat: "微信对端标识",
  github: "owner/repo",
};

interface PickableScopeItem {
  scopeKey: string;
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
}

function extractChatIdFromScopeKey(scopeKey: string): string {
  const parts = scopeKey.split("/");
  if (parts[0] === "github" && parts[2] === "repo" && parts[3] && parts[4]) {
    return `${parts[3]}/${parts[4]}`;
  }
  return parts[3] ?? "";
}

function collectPickableScopes(overview: WorldOverviewResponse): PickableScopeItem[] {
  const map = new Map<string, PickableScopeItem>();
  for (const item of [...(overview.discoveredScopes ?? []), ...overview.scopes]) {
    if (map.has(item.scopeKey)) continue;
    map.set(item.scopeKey, {
      scopeKey: item.scopeKey,
      platform: item.platform,
      botId: item.botId,
      chatKind: item.chatKind,
      chatLabel: item.chatLabel,
      ...(item.topicLabel ? { topicLabel: item.topicLabel } : {}),
    });
  }
  return [...map.values()];
}

function resolveEditorScopeKey(params: {
  chosenExisting?: PickableScopeItem;
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  label: string;
  explicitChatId: string;
  topic: string;
}): string {
  const { chosenExisting, platform, botId, chatKind, label, explicitChatId, topic } = params;
  const matchesPicked =
    chosenExisting &&
    chosenExisting.platform === platform &&
    chosenExisting.botId === botId &&
    chosenExisting.chatKind === chatKind &&
    (explicitChatId === "" || explicitChatId === extractChatIdFromScopeKey(chosenExisting.scopeKey)) &&
    topic === (chosenExisting.topicLabel ?? "");
  if (matchesPicked) return chosenExisting.scopeKey;

  const chatSegment = explicitChatId || label.replace(/\s+/g, "-");
  if (platform === "github") {
    if (!topic) return `github/${botId}/repo/${chatSegment}`;
    const cleanIssue = topic.replace(/^#/, "");
    return /^\d+$/.test(cleanIssue)
      ? `github/${botId}/repo/${chatSegment}/issue/${cleanIssue}`
      : `github/${botId}/repo/${chatSegment}/topic/${topic.replace(/\s+/g, "-")}`;
  }
  return topic
    ? `${platform}/${botId}/${chatKind}/${chatSegment}/topic/${topic.replace(/\s+/g, "-")}`
    : `${platform}/${botId}/${chatKind}/${chatSegment}`;
}

/** Props for `BindingEditorModal`. Supports both create mode and edit mode (`binding` provided). */
export interface BindingEditorModalProps {
  open?: boolean;
  overview: WorldOverviewResponse;
  sessionId: string;
  binding?: WorldBindingRecord | null;
  busy: boolean;
  onCreateBinding: (payload: CreateWorldBindingPayload) => Promise<void>;
  onPatchBinding?: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onSplitIndependent?: (scopeKey: string) => Promise<unknown>;
  onClose: () => void;
}

function EditBindingBody({
  binding: b,
  overview,
  busy,
  onPatchBinding,
  onSplitIndependent,
}: {
  binding: WorldBindingRecord;
  overview: WorldOverviewResponse;
  busy: boolean;
  onPatchBinding: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onSplitIndependent?: (scopeKey: string) => Promise<unknown>;
}) {
  const [labelDraft, setLabelDraft] = useState(b.chatLabel);
  useEffect(() => setLabelDraft(b.chatLabel), [b.name, b.chatLabel]);

  const isolation = resolveBindingIsolation(b, overview.bindings);
  const triggerChoice = triggerChoiceOf(b);

  const handleTriggerChange = (choice: InboundTriggerChoice) => {
    const patch: PatchWorldBindingPayload =
      choice === "observe"
        ? { on: "off", observe: true }
        : choice === "mention"
          ? { on: "mention", observe: false }
          : { on: "all", observe: true };
    void onPatchBinding(b.name, patch);
  };

  const handleSaveLabel = () => {
    const trimmed = labelDraft.trim();
    if (trimmed && trimmed !== b.chatLabel) void onPatchBinding(b.name, { chatLabel: trimmed });
  };

  return (
    <div className="space-y-4">
      {b.compatibility && b.compatibility.status !== "compatible" && (
        <Notice tone={b.compatibility.status === "incompatible" ? "danger" : "attention"}>
          {b.compatibility.reason}
        </Notice>
      )}

      <SettingsGroup>
        <PrefRow label="显示名称">
          <div className="flex items-center gap-2">
            <Input
              size="sm"
              aria-label="显示名称"
              value={labelDraft}
              disabled={busy}
              onChange={(e) => setLabelDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleSaveLabel();
              }}
              className="w-44"
            />
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || labelDraft.trim() === "" || labelDraft.trim() === b.chatLabel}
              onClick={handleSaveLabel}
            >
              改名
            </Button>
          </div>
        </PrefRow>

        <PrefRow label="上下文隔离" hint={isolation.label}>
          {isolation.mode === "shared" && onSplitIndependent ? (
            <TextAction disabled={busy} onClick={() => void onSplitIndependent(b.scopeKey)}>
              拆为独立会话
            </TextAction>
          ) : (
            <span className="text-xs text-fg-muted">{b.isPassThrough ? "精确直通" : "正常"}</span>
          )}
        </PrefRow>
      </SettingsGroup>

      <BindingBehaviorControls
        binding={b}
        triggerChoice={triggerChoice}
        busy={busy}
        onTriggerChange={handleTriggerChange}
        onPatchBinding={onPatchBinding}
      />

      <CollapsibleSection title="技术标识" defaultOpen={false}>
        <div className="p-3">
          <KeyValue size="xs">
            <KeyValueRow label="规则名" mono>{b.name}</KeyValueRow>
            <KeyValueRow label="空间键" mono>{b.scopeKey}</KeyValueRow>
            <KeyValueRow label="会话 ID" mono>{b.sessionId}</KeyValueRow>
            {b.inboundFilter && <KeyValueRow label="入站脚本" mono>{b.inboundFilter}</KeyValueRow>}
            {b.outboundFilter && <KeyValueRow label="出站脚本" mono>{b.outboundFilter}</KeyValueRow>}
          </KeyValue>
        </div>
      </CollapsibleSection>
    </div>
  );
}

interface CreateBindingFormFieldsProps {
  pickableScopes: readonly PickableScopeItem[];
  selectedKey: string;
  platform: WorldPlatform;
  chatKind: WorldChatKind;
  botId: string;
  chatLabel: string;
  chatId: string;
  topicLabel: string;
  onSelectPickable: (scopeKey: string) => void;
  onChangePlatform: (next: WorldPlatform) => void;
  onChangeChatKind: (next: WorldChatKind) => void;
  onChangeBotId: (next: string) => void;
  onChangeChatLabel: (next: string) => void;
  onChangeChatId: (next: string) => void;
  onChangeTopicLabel: (next: string) => void;
}

function CreateBindingFormFields(props: CreateBindingFormFieldsProps) {
  const { pickableScopes, selectedKey, platform, chatKind, botId, chatLabel, chatId, topicLabel } = props;
  const [manualOpen, setManualOpen] = useState(selectedKey === "");
  useEffect(() => setManualOpen(selectedKey === ""), [selectedKey]);

  return (
    <div className="space-y-3">
      {pickableScopes.length > 0 && (
        <Field label="从已发现空间选择">
          <Select size="sm" aria-label="从已发现空间选择" value={selectedKey} onChange={(e) => props.onSelectPickable(e.target.value)}>
            <option value="">手动填写</option>
            {pickableScopes.map((s) => {
              const shortId = extractChatIdFromScopeKey(s.scopeKey);
              const truncated = shortId.length > 14 ? `${shortId.slice(0, 6)}…${shortId.slice(-4)}` : shortId;
              return (
                <option key={s.scopeKey} value={s.scopeKey}>
                  [{BINDING_PLATFORM_LABELS[s.platform]}] {s.chatLabel}
                  {s.topicLabel ? ` / ${s.topicLabel}` : ""}
                  {truncated ? ` (${truncated})` : ""}
                </option>
              );
            })}
          </Select>
        </Field>
      )}

      <div className="grid grid-cols-2 gap-3">
        <Field label="平台">
          <Select size="sm" aria-label="平台" value={platform} onChange={(e) => props.onChangePlatform(e.target.value as WorldPlatform)}>
            {(Object.entries(BINDING_PLATFORM_LABELS) as [WorldPlatform, string][]).map(([val, label]) => (
              <option key={val} value={val}>{label}</option>
            ))}
          </Select>
        </Field>
        <Field label="类型">
          <Select size="sm" aria-label="类型" value={chatKind} onChange={(e) => props.onChangeChatKind(e.target.value as WorldChatKind)}>
            <option value="group">群聊 / 频道</option>
            <option value="private">私聊</option>
          </Select>
        </Field>
      </div>

      <Field label="显示名称" required>
        <Input size="sm" value={chatLabel} onChange={(e) => props.onChangeChatLabel(e.target.value)} placeholder="例如：研发群" />
      </Field>

      <CollapsibleSection
        title="手动填写标识"
        meta={selectedKey !== "" ? "已自动填充" : undefined}
        defaultOpen={false}
        open={manualOpen}
        onOpenChange={setManualOpen}
      >
        <div className="space-y-3 p-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="机器人 ID">
              <Input size="sm" value={botId} onChange={(e) => props.onChangeBotId(e.target.value)} placeholder="App ID / Bot ID" />
            </Field>
            <Field label="真实空间 ID">
              <Input size="sm" value={chatId} onChange={(e) => props.onChangeChatId(e.target.value)} placeholder={PLATFORM_CHAT_ID_PLACEHOLDERS[platform]} />
            </Field>
          </div>
          <Field label="话题 / 子线程">
            <Input size="sm" value={topicLabel} onChange={(e) => props.onChangeTopicLabel(e.target.value)} placeholder="可选" />
          </Field>
        </div>
      </CollapsibleSection>
    </div>
  );
}

/** Modal dialog for creating or editing a space binding rule inside `WorldBindingsView`. */
export function BindingEditorModal({
  open = true,
  overview,
  sessionId,
  binding,
  busy,
  onCreateBinding,
  onPatchBinding,
  onSplitIndependent,
  onClose,
}: BindingEditorModalProps) {
  const [selectedKey, setSelectedKey] = useState("");
  const [platform, setPlatform] = useState<WorldPlatform>("qq");
  const [botId, setBotId] = useState(overview.bots[0]?.botId ?? "");
  const [chatKind, setChatKind] = useState<WorldChatKind>("group");
  const [chatLabel, setChatLabel] = useState("");
  const [chatId, setChatId] = useState("");
  const [topicLabel, setTopicLabel] = useState("");

  const pickableScopes = useMemo(() => collectPickableScopes(overview), [overview]);

  const handleSelectPickable = (scopeKey: string) => {
    setSelectedKey(scopeKey);
    const chosen = pickableScopes.find((s) => s.scopeKey === scopeKey);
    if (!chosen) return;
    setPlatform(chosen.platform);
    setBotId(chosen.botId);
    setChatKind(chosen.chatKind);
    setChatLabel(chosen.chatLabel);
    setChatId(extractChatIdFromScopeKey(chosen.scopeKey));
    setTopicLabel(chosen.topicLabel ?? "");
  };

  const handleAddBinding = async () => {
    const label = chatLabel.trim();
    const resolvedBotId = botId.trim() || "default";
    if (!label) return;
    const topic = topicLabel.trim();
    const scopeKey = resolveEditorScopeKey({
      chosenExisting: pickableScopes.find((s) => s.scopeKey === selectedKey),
      platform,
      botId: resolvedBotId,
      chatKind,
      label,
      explicitChatId: chatId.trim(),
      topic,
    });
    await onCreateBinding({
      scopeKey,
      sessionId,
      botId: resolvedBotId,
      platform,
      chatKind,
      chatLabel: label,
      ...(topic ? { topicLabel: topic } : {}),
      on: "mention",
      observe: false,
      back: platform === "qq" ? "reply" : "send",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: false,
    });
    onClose();
  };

  if (binding && onPatchBinding) {
    return (
      <Modal
        open={open}
        title={`编辑规则 · ${binding.chatLabel}`}
        onClose={onClose}
        widthClass="sm:max-w-lg"
        footer={<Button variant="primary" size="sm" onClick={onClose}>完成</Button>}
      >
        <EditBindingBody
          binding={binding}
          overview={overview}
          busy={busy}
          onPatchBinding={onPatchBinding}
          onSplitIndependent={onSplitIndependent}
        />
      </Modal>
    );
  }

  return (
    <Modal
      open={open}
      title="添加空间绑定规则"
      titleInfo="在群里 @ 机器人发一条消息后，该群会自动出现在已发现列表中供直接选择。"
      onClose={onClose}
      widthClass="sm:max-w-lg"
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose}>取消</Button>
          <Button variant="primary" size="sm" disabled={busy || chatLabel.trim() === ""} onClick={() => void handleAddBinding()}>
            保存规则
          </Button>
        </>
      }
    >
      <CreateBindingFormFields
        pickableScopes={pickableScopes}
        selectedKey={selectedKey}
        platform={platform}
        chatKind={chatKind}
        botId={botId}
        chatLabel={chatLabel}
        chatId={chatId}
        topicLabel={topicLabel}
        onSelectPickable={handleSelectPickable}
        onChangePlatform={(val) => { setPlatform(val); setSelectedKey(""); }}
        onChangeChatKind={(val) => { setChatKind(val); setSelectedKey(""); }}
        onChangeBotId={(val) => { setBotId(val); setSelectedKey(""); }}
        onChangeChatLabel={setChatLabel}
        onChangeChatId={(val) => { setChatId(val); setSelectedKey(""); }}
        onChangeTopicLabel={setTopicLabel}
      />
    </Modal>
  );
}
