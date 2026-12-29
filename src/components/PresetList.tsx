import { useState } from 'react'
import { Plus } from 'lucide-react'
import { newPreset, presetLabels } from '../lib/library'
import type { Library } from '../lib/useLibrary'
import type { CharacterPrompt, GenerationRecipe, TextPreset } from '../types/domain'
import { LibraryDialog } from './LibraryDialog'
import { LibraryItem } from './LibraryItem'

interface PresetListProps {
  kind: TextPreset['kind']
  library: Library
  items: TextPreset[]
  recipe: GenerationRecipe
  onDelete: (item: TextPreset) => void
  onApply: (item: TextPreset, target?: number) => void
}

const emptyHints = {
  artist: '在右侧选中文字，点「存为画师串」。也可以把已有词条另存为画师串。',
  prompt: '在右侧点「保存提示词组」，下次可以一起载入正向和反向词。',
  outfit: '在角色正向词中选中服装描述，点「存入衣橱」，或在这里新建穿搭。',
}

interface Replacement {
  item: TextPreset
  before: string
  negativeBefore: string
}

export function PresetList({ kind, library, items, recipe, onApply, onDelete }: PresetListProps) {
  const [replacing, setReplacing] = useState<Replacement | null>(null)
  // An in-flight import can finish while the replacement preview is open.
  const changed = replacing !== null
    && (replacing.before !== recipe.prompt || replacing.negativeBefore !== recipe.negativePrompt)
  // If a character is removed or the recipe is replaced, never retarget by the old index.
  const [target, setTarget] = useState<CharacterPrompt | null>(null)
  const targetIndex = target ? recipe.characters.indexOf(target) : -1
  const label = presetLabels[kind]
  const action = kind === 'artist' ? '追加画师串' : kind === 'prompt' ? '应用提示词组' : '穿上'
  const busy = library.presets.busy

  function apply(item: TextPreset) {
    if (kind === 'prompt' && (recipe.prompt || recipe.negativePrompt)
      && (item.prompt !== recipe.prompt || item.negativePrompt !== recipe.negativePrompt)) {
      setReplacing({ item, before: recipe.prompt, negativeBefore: recipe.negativePrompt })
    } else {
      onApply(item, kind === 'outfit' ? targetIndex : undefined)
    }
  }

  return (
    <div className="library-tab-body">
      <button type="button" className="outline sm" disabled={busy} onClick={() => library.editPreset(newPreset(kind), true)}>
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
          && !library.query.trim() && <p className="empty-hint">{emptyHints[kind]}</p>
      ) : (
        <ul className="library-list">
          {items.map((p) => (
            <LibraryItem key={p.id} rowId={p.id} type={label} name={p.name} busy={busy}
              selected={kind === 'prompt' && recipe.promptGroup?.id === p.id}
              badges={kind === 'prompt' && recipe.promptGroup?.id === p.id && <span className="status-tag mint">已载入</span>}
              lines={[p.prompt, p.negativePrompt && `反向 · ${p.negativePrompt}`].filter(Boolean)}
              onEdit={() => library.editPreset(p, true)} onDelete={() => onDelete(p)}>
              <button type="button" className="chip-btn active" aria-label={`${action} ${p.name}`}
                disabled={busy || (kind === 'outfit' && targetIndex < 0)} onClick={() => apply(p)}>
                {action}
              </button>
            </LibraryItem>
          ))}
        </ul>
      )}
      {replacing && (
        <LibraryDialog title="替换当前提示词？" confirm="确认替换" valid={!changed}
          error={changed ? '当前提示词已变化。请取消后重新选择，核对新内容。' : undefined}
          onCancel={() => setReplacing(null)}
          onConfirm={() => { onApply(replacing.item); setReplacing(null) }}>
          <p>「{replacing.item.name}」将替换正向和反向原文。挂载词条、角色和生成设置保持不变。</p>
          <div className="replacement-preview" tabIndex={0} role="group" aria-label="替换前后对比">
            {[
              ['正向', replacing.before, replacing.item.prompt],
              ['反向', replacing.negativeBefore, replacing.item.negativePrompt],
            ].map(([field, before, after]) => (
              <div key={field}>
                <strong>{field}提示词</strong>
                {before === after ? <p>保持不变</p> : (
                  <>
                    <p><span>当前</span>{before || '（空）'}</p>
                    <p><span>替换后</span>{after || '（清空）'}</p>
                  </>
                )}
              </div>
            ))}
          </div>
        </LibraryDialog>
      )}
    </div>
  )
}
