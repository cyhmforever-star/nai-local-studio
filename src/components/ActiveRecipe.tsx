import { useMemo, useState } from 'react'
import { ChevronDown, ContactRound, Layers, Pencil, X } from 'lucide-react'
import { characterName, jumpToEditor, type CharacterRows } from '../lib/useCharacterRows'
import type { Library } from '../lib/useLibrary'
import type { GenerationRecipe } from '../types/domain'
import { AppliedPrompt } from './AppliedPrompt'
import { characterColor } from './CharacterBoard'

interface ActiveRecipeProps {
  recipe: GenerationRecipe
  library: Library
  rows: CharacterRows
  onChangeRecipe: (update: (prev: GenerationRecipe) => GenerationRecipe) => void
}

const previewLimit = 3

export function ActiveRecipe({ recipe, library, rows, onChangeRecipe }: ActiveRecipeProps) {
  const [expanded, setExpanded] = useState(false)
  const { snippetIds, characters } = recipe
  const { items, status, busy } = library.snippets
  const byId = useMemo(() => new Map(items.map(s => [s.id, s])), [items])
  if (!recipe.promptGroup && !snippetIds.length && !characters.length) return null
  const hidden = Math.max(0, snippetIds.length - previewLimit) + Math.max(0, characters.length - previewLimit)
  const limit = expanded ? undefined : previewLimit
  const missingHidden = !expanded && status === 'ready' && snippetIds.length > previewLimit
    && snippetIds.some((id, index) => index >= previewLimit && !byId.has(id))

  // XY and archive recipes can repeat an ID. Unmount only this occurrence.
  function detach(index: number) {
    onChangeRecipe(prev => ({ ...prev, snippetIds: prev.snippetIds.filter((_, i) => i !== index) }))
  }

  return (
    <section className="active-recipe" aria-label="当前使用">
      <div className="active-recipe-heading">
        <h3 id="active-recipe-heading" tabIndex={-1}><Layers /> 当前使用</h3>
        {hidden > 0 ? (
          <button type="button" aria-expanded={expanded} className="active-recipe-toggle" data-warning={missingHidden}
            data-help={expanded ? '每类仅显示前三项' : '显示全部挂载词条和角色'}
            onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起列表' : `另有 ${hidden} 项`}{missingHidden && ' · 词条缺失'} <ChevronDown />
          </button>
        ) : <span>点名称编辑</span>}
      </div>
      <div className="active-recipe-list">
        <AppliedPrompt recipe={recipe} library={library} onChangeRecipe={onChangeRecipe} />
        {snippetIds.length > 0 && (
          <div className="active-recipe-row mounted-snippets-bar" role="group" aria-label="已挂载词条">
            <span className="active-recipe-label">挂载词条</span>
            <div className="active-recipe-items">
              {snippetIds.slice(0, limit).map((id, index) => {
                const snippet = byId.get(id)
                if (!snippet) {
                  const missing = status === 'ready'
                  return (
                    <button type="button" key={`${index}:${id}`} className="active-unavailable"
                      data-help={missing ? '库中已没有该词条，生成前请将它卸载' : '未读取此词条，仍可从当前配方卸载'}
                      onClick={() => detach(index)}>
                      {missing ? '缺失词条' : '未载入词条'} #{index + 1} · 卸载 <X />
                    </button>
                  )
                }
                return (
                  <span className="active-item" key={`${index}:${id}`}>
                    <button type="button" className="active-item-edit" disabled={busy}
                      aria-label={`编辑挂载词条 ${snippet.name}`}
                      data-help={`编辑词条库中的「${snippet.name}」，待执行任务也会读取修改后的内容`}
                      onClick={() => library.requestSnippet(id)}>
                      <span className="active-item-name">{snippet.name}</span><Pencil />
                    </button>
                    <button type="button" className="active-item-remove"
                      aria-label={`卸载词条 #${index + 1} ${snippet.name}`}
                      data-help="仅卸载这一项，保留素材库原件和其他挂载"
                      onClick={() => detach(index)}>
                      <X />
                    </button>
                  </span>
                )
              })}
            </div>
          </div>
        )}
        {characters.length > 0 && (
          <div className="active-recipe-row" role="group" aria-label="当前角色">
            <span className="active-recipe-label">角色</span>
            <div className="active-recipe-items">
              {characters.slice(0, limit).map((character, index) => {
                const source = character.sourceCard?.name
                const name = characterName(character)
                const label = `#${index + 1}`
                return (
                  <span key={rows.rowKeys[index]} className="active-item" data-enabled={character.enabled}>
                    <button type="button" className="active-item-edit"
                      aria-label={`编辑当前角色 ${label} ${name}${character.enabled ? '' : '（停用）'}`}
                      aria-description={character.enabled ? '已启用' : undefined}
                      aria-controls={`char-prompt-${index}`}
                      data-help={`编辑角色 ${label} 的提示词${source ? `，保留角色卡「${source}」原件` : ''}`}
                      onClick={() => jumpToEditor(`char-prompt-${index}`)}>
                      <span style={{ color: character.enabled ? characterColor(index) : undefined }}>{label}</span>
                      {source && <ContactRound />}
                      <span className="active-item-name">{name}</span>
                      <span className="active-role-status">{character.enabled ? '启用' : '停用'}</span>
                    </button>
                    <button type="button" className="active-item-remove" disabled={library.cards.busy}
                      aria-label={`从配方移除角色 ${label}`} data-help="仅从配方移除这名角色，保留素材库原件和参考图"
                      onClick={() => rows.removeCharacter(index)}>
                      <X />
                    </button>
                  </span>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
