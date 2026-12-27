import { useState } from 'react'
import { Edit3, Plus, Trash2 } from 'lucide-react'
import { newPreset, presetLabels } from '../lib/library'
import type { Library } from '../lib/useLibrary'
import type { CharacterPrompt, GenerationRecipe, TextPreset } from '../types/domain'
import { LibraryDialog } from './LibraryDialog'

interface PresetListProps {
  kind: TextPreset['kind']
  library: Library
  items: TextPreset[]
  recipe: GenerationRecipe
  onDelete: (item: TextPreset) => void
  onApply: (item: TextPreset, target?: number) => void
}

const emptyHints = {
  artist: '在右侧选中画师或风格片段，点「存为画师串」。也可以从词条库另存。',
  prompt: '在右侧点「保存提示词组」，下次可以一起载入正向和反向词。',
  outfit: '在角色正向词里选中服装描述，点「存入衣橱」，或在这里新建穿搭。',
}

export function PresetList({ kind, library, items, recipe, onApply, onDelete }: PresetListProps) {
  const [replacing, setReplacing] = useState<TextPreset | null>(null)
  // If a character is removed or the recipe is replaced, never retarget by the old index.
  const [target, setTarget] = useState<CharacterPrompt | null>(null)
  const targetIndex = target ? recipe.characters.indexOf(target) : -1
  const label = presetLabels[kind]
  const action = kind === 'artist' ? '追加画师串' : kind === 'prompt' ? '应用提示词组' : '穿上'
  const busy = library.presets.busy

  function apply(item: TextPreset) {
    if (kind === 'prompt' && (recipe.prompt || recipe.negativePrompt)
      && (item.prompt !== recipe.prompt || item.negativePrompt !== recipe.negativePrompt)) {
      setReplacing(item)
    } else {
      onApply(item, kind === 'outfit' ? targetIndex : undefined)
    }
  }

  return (
    <div className="library-tab-body">
      <button type="button" className="outline sm" disabled={busy} onClick={() => library.editPreset(newPreset(kind))}>
        <Plus /> 新建{label}
      </button>
      {kind === 'outfit' && (recipe.characters.length === 0 ? (
        <p className="subtle-note">请先添加角色，或从角色卡载入，再选择穿搭。</p>
      ) : (
        <label className="wardrobe-target">
          穿搭目标角色
          <select aria-label="穿搭目标角色" value={targetIndex} onChange={(e) => setTarget(recipe.characters[Number(e.target.value)])}>
            <option value={-1} disabled>选择要换装的角色</option>
            {recipe.characters.map((character, i) => (
              <option key={i} value={i}>#{i + 1} {character.enabled ? '' : '（已停用）'}{character.prompt.slice(0, 42)}</option>
            ))}
          </select>
        </label>
      ))}
      {items.length === 0 ? (
        library.presets.status === 'ready' && !library.presets.items.some((p) => p.kind === kind)
          && <p className="empty-hint">{emptyHints[kind]}</p>
      ) : (
        <ul className="library-list">
          {items.map((p) => (
            <li key={p.id} className="library-card">
              <div className="library-card-main">
                <div className="library-card-title"><strong>{p.name}</strong></div>
                {p.prompt && <p className="mono-excerpt">{p.prompt}</p>}
                {p.negativePrompt && <p className="mono-excerpt">反向：{p.negativePrompt}</p>}
              </div>
              <div className="library-card-actions">
                <button type="button" className="chip-btn active" aria-label={`${action} ${p.name}`}
                  disabled={busy || (kind === 'outfit' && targetIndex < 0)} onClick={() => apply(p)}>
                  {action}
                </button>
                <button type="button" className="icon-btn-sm" aria-label={`编辑${label} ${p.name}`}
                  disabled={busy} onClick={() => library.editPreset(p)}><Edit3 /></button>
                <button type="button" className="icon-btn-sm danger-icon" aria-label={`删除${label} ${p.name}`}
                  disabled={busy} onClick={() => onDelete(p)}><Trash2 /></button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {replacing && (
        <LibraryDialog title="替换当前提示词？" confirm="确认替换" onCancel={() => setReplacing(null)}
          onConfirm={() => { onApply(replacing); setReplacing(null) }}>
          <p>将用「{replacing.name}」替换当前两栏原文。挂载词条、角色和生成设置不变。</p>
          <div className="replacement-preview" tabIndex={0}>
            <p>正向：{replacing.prompt || '（清空）'}</p>
            <p>反向：{replacing.negativePrompt || '（清空）'}</p>
          </div>
        </LibraryDialog>
      )}
    </div>
  )
}
