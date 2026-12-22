/**
 * Quiet progressive-disclosure row rendered in Simple View scope detail ONLY when
 * at least one enabled extension slash command applies to the selected scope.
 */
import { GlyphIcon, ICONS, ListRow, TextAction } from "@prismshadow/penguin-ui";
import type { WorldRegisteredCommandInfo } from "../../../shared/vocabulary.js";
import { filterScopeExtensionCommands, formatCommandPreview } from "./extension-helpers";

export interface SimpleScopeCommandsRowProps {
  scopeKey: string;
  commands?: readonly WorldRegisteredCommandInfo[];
  onViewExtensions: () => void;
}

export function SimpleScopeCommandsRow({
  scopeKey,
  commands,
  onViewExtensions,
}: SimpleScopeCommandsRowProps) {
  const matched = filterScopeExtensionCommands(commands, scopeKey);
  if (matched.length === 0) return null;

  return (
    <div className="border-b border-line-muted pb-3">
      <ListRow
        leading={<GlyphIcon d={ICONS.sparkles} size={14} className="text-fg-muted" />}
        title={`已启用 ${matched.length} 条快捷指令`}
        description={formatCommandPreview(matched)}
        trailing={<TextAction onClick={onViewExtensions}>查看</TextAction>}
      />
    </div>
  );
}
