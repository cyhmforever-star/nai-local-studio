import { useState } from 'react'
import { BookmarkPlus, Crosshair, ListFilter, MapPin, Plus, Shirt, Trash2, Users } from 'lucide-react'
import type { StudioIpc } from '../lib/ipc'
import { applyTextPreset, makeCharacterCard, newPreset } from '../lib/library'
import type { Library } from '../lib/useLibrary'
import {
  clampFreePosition,
  computeEffectiveState,
  coordToGridLabel,
  nextDefaultCharacterPosition,
  snapV45Position,
} from '../lib/recipe'
import type { CharacterPosition, CharacterPrompt, GenerationRecipe } from '../types/domain'
import { CharacterBoard, characterColor } from './CharacterBoard'
import { PromptEditor } from './PromptEditor'
import { OutfitSnapshot } from './OutfitSnapshot'

interface CharacterStageProps {
  recipe: GenerationRecipe
  client: StudioIpc
  onChangeRecipe: (updater: (prev: GenerationRecipe) => GenerationRecipe) => void
  library: Library
  onRegisterInserter: (insertFn: (token: string) => void) => (() => void) | void
}

export function CharacterStage({
  recipe,
  client,
  onChangeRecipe,
  library,
  onRegisterInserter,
}: CharacterStageProps) {
  const eff = computeEffectiveState(recipe)
  const [selectedIdx, setSelectedIdx] = useState(0)
  const { cardCapture, setCardCapture } = library
  // Characters have no persisted ID. New rows only append (including loaded
  // cards), so keep the surviving keys after a removal. A new cast remounts
  // this stage in App. Never serialize these editor keys into a recipe.
  const [survivingKeys, setSurvivingKeys] = useState<number[]>([])
  const rowKeys = [...survivingKeys]
  while (rowKeys.length < recipe.characters.length) rowKeys.push((rowKeys.at(-1) ?? -1) + 1)
  const saving = library.cards.busy
  const outfits = library.presets.items.filter((p) => p.kind === 'outfit')
  const activeRefs = recipe.preciseReferences.filter((r) => r.enabled).length
    + recipe.vibes.filter((v) => v.enabled).length

  // Switching to V4.5 can disable the selected seventh (or later) character.
  // Keep grid operations on a visible target and leave disabled drafts intact.
  const boundedIdx = Math.min(selectedIdx, Math.max(0, recipe.characters.length - 1))
  const firstEnabled = recipe.characters.findIndex((c) => c.enabled)
  const activeIdx = recipe.characters[boundedIdx]?.enabled || firstEnabled < 0 ? boundedIdx : firstEnabled
  const enabledCount = recipe.characters.filter((c) => c.enabled).length
  const canAdd = recipe.characters.length < eff.maxCharacters

  function normalizeForCurrentModel(raw: CharacterPosition): CharacterPosition {
    const clamped = clampFreePosition(raw)
    return eff.effectiveV5 ? clamped : snapV45Position(clamped)
  }

  function addCharacter() {
    if (!canAdd) return
    setSelectedIdx(recipe.characters.length)
    onChangeRecipe((prev) => {
      const prevEff = computeEffectiveState(prev)
      if (prev.characters.length >= prevEff.maxCharacters) return prev
      const freeform = prevEff.effectiveV5
      const rawPos = nextDefaultCharacterPosition(prev.characters, freeform)
      const position = freeform ? clampFreePosition(rawPos) : snapV45Position(rawPos)
      const nextChars: CharacterPrompt[] = [
        ...prev.characters,
        {
          prompt: '',
          uc: '',
          position,
          enabled: true,
        },
      ]
      return {
        ...prev,
        useCoords: true,
        characters: nextChars,
      }
    })
  }

  function updateCharacter(idx: number, patch: Partial<CharacterPrompt>) {
    onChangeRecipe((prev) => {
      const maxChars = computeEffectiveState(prev).maxCharacters
      const currEnabled = prev.characters.filter((c) => c.enabled).length
      return {
        ...prev,
        characters: prev.characters.map((c, i) => {
          if (i !== idx) return c
          if (patch.enabled === true && !c.enabled && currEnabled >= maxChars) {
            return c
          }
          return { ...c, ...patch }
        }),
      }
    })
  }

  function removeCharacter(idx: number) {
    function afterRemoval(target: number | null) {
      if (target === null || target === idx) return null
      return target > idx ? target - 1 : target
    }
    setSurvivingKeys(rowKeys.filter((_, i) => i !== idx))
    setCardCapture((draft) => {
      if (!draft) return null
      const index = afterRemoval(draft.index)
      return index === null ? null : { ...draft, index }
    })
    setSelectedIdx(activeIdx > idx ? activeIdx - 1 : activeIdx)
    onChangeRecipe((prev) => ({
      ...prev,
      characters: prev.characters.filter((_, i) => i !== idx),
    }))
  }

  function setCharacterCoord(idx: number, raw: CharacterPosition) {
    setSelectedIdx(idx)
    const nextPos = normalizeForCurrentModel(raw)
    onChangeRecipe((prev) => ({
      ...prev,
      useCoords: true,
      characters: prev.characters.map((c, i) => (i === idx ? { ...c, position: nextPos } : c)),
    }))
  }

  function jumpToEditor(id: string) {
    const editor = document.getElementById(id)
    editor?.focus({ preventScroll: true })
    editor?.scrollIntoView?.({ block: 'center' })
  }

  async function confirmSaveCard(idx: number) {
    const target = recipe.characters[idx]
    if (saving || cardCapture?.index !== idx || !target?.prompt.trim() || !cardCapture.name.trim()) return
    const card = makeCharacterCard(recipe, cardCapture.name, target, cardCapture.bindRefs ? 'current' : 'none')
    if (await library.cards.save(card)) {
      setCardCapture((current) => current === cardCapture ? null : current)
    }
  }

  return (
    <section className="panel-section character-stage-section" aria-label="多角色空间提示词与 2D 舞台">
      <div className="section-header">
        <h3><Users /> 角色舞台</h3>
        <span className="stage-count">{enabledCount} / {eff.maxCharacters} 角色</span>
        <button
          type="button"
          className="outline sm"
          disabled={!canAdd}
          title={canAdd ? undefined : `当前模型最多载入 ${eff.maxCharacters} 名角色`}
          onClick={addCharacter}
        >
          <Plus /> 添加角色
        </button>
      </div>

      {recipe.characters.length > 0 && (
        <div className="coords-toggle-bar">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={recipe.useCoords}
              onChange={(e) => onChangeRecipe((prev) => ({
                ...prev,
                useCoords: e.target.checked,
              }))}
            />
            <span>指定角色位置</span>
          </label>
          <span className="muted-caption">
            {eff.effectiveV5
              ? 'V5 自由坐标 · 0–1'
              : 'V4.5 吸附至 5×5 网格'}
          </span>
        </div>
      )}

      {recipe.characters.length > 0 && (
        <CharacterBoard recipe={recipe} freeform={eff.effectiveV5} rowKeys={rowKeys}
          activeIdx={activeIdx} onSelect={setSelectedIdx} onPosition={setCharacterCoord} />
      )}

      {/* Per-Character Cards */}
      {recipe.characters.length === 0 ? (
        <p className="empty-hint">
          添加角色，分别设置外貌、服装和位置。也可以从素材库载入角色卡。
        </p>
      ) : (
        <div className="character-list">
          {recipe.characters.length > 1 && (
            <label className="character-jump">
              <ListFilter /> 快速定位
              <select value="" aria-label="定位角色编辑器"
                onChange={(e) => jumpToEditor(e.target.value)}>
                <option value="" disabled>跳至提示词…</option>
                <option value="base-positive-prompt">基础正向提示词</option>
                {recipe.characters.map((char, i) => (
                  <option key={rowKeys[i]} value={`char-prompt-${i}`}>
                    #{i + 1} {char.enabled ? '' : '（停用）'}{char.prompt.trim().slice(0, 36) || '未填写'}
                  </option>
                ))}
              </select>
            </label>
          )}
          {recipe.characters.map((char, idx) => {
            const color = characterColor(idx)
            const isSelected = idx === activeIdx
            const capReachedForEnable = !char.enabled && enabledCount >= eff.maxCharacters
            const effectivePos = char.position
              ? eff.effectiveV5
                ? clampFreePosition(char.position)
                : snapV45Position(char.position)
              : null

            return (
              <div
                key={rowKeys[idx]}
                className={`character-editor-card ${isSelected ? 'selected' : ''} ${char.enabled ? '' : 'muted-card'}`}
                onFocusCapture={(e) => {
                  if (e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement) setSelectedIdx(idx)
                }}
                onClick={() => setSelectedIdx(idx)}
              >
                <div className="character-card-header">
                  <div className="character-badge-group">
                    <span className="char-color-pill" style={{ background: color }} />
                    <label
                      className="checkbox-row"
                      title={
                        capReachedForEnable
                          ? `当前模型最多允许同时启用 ${eff.maxCharacters} 名角色`
                          : undefined
                      }
                    >
                      <input
                        type="checkbox"
                        aria-label={`启用角色 #${idx + 1}`}
                        checked={char.enabled}
                        disabled={capReachedForEnable}
                        onChange={(e) => {
                          const nextEnabled = e.target.checked
                          if (nextEnabled && capReachedForEnable) return
                          updateCharacter(idx, { enabled: nextEnabled })
                        }}
                      />
                      <span>角色 #{idx + 1}</span>
                    </label>
                    {effectivePos && recipe.useCoords ? (
                      <span className="meta-pill mono-token">
                        <MapPin />
                        {eff.effectiveV5
                          ? `(${effectivePos.x}, ${effectivePos.y})`
                          : `${coordToGridLabel(effectivePos)} (${effectivePos.x}, ${effectivePos.y})`}
                      </span>
                    ) : (
                      <span className="meta-pill">{recipe.useCoords ? '默认位置' : 'AI 自动位置'}</span>
                    )}
                  </div>

                  <button
                    type="button"
                    className="icon-btn-sm danger-icon"
                    aria-label={`移除角色 #${idx + 1}`}
                    title={`移除角色 #${idx + 1}`}
                    disabled={saving}
                    onClick={(e) => {
                      e.stopPropagation()
                      removeCharacter(idx)
                    }}
                  >
                    <Trash2 />
                  </button>
                  <div className="character-card-tools">
                    <button
                      type="button"
                      className="chip-btn"
                      onClick={(e) => {
                        e.stopPropagation()
                        if (char.position) updateCharacter(idx, { position: null })
                        else setCharacterCoord(idx, nextDefaultCharacterPosition(recipe.characters, eff.effectiveV5))
                      }}
                    >
                      <Crosshair /> {char.position ? '改为 AI 排布' : '指定坐标'}
                    </button>
                    <button
                      type="button"
                      className="chip-btn"
                      disabled={saving}
                      aria-expanded={cardCapture?.index === idx}
                      onClick={(e) => {
                        e.stopPropagation()
                        setCardCapture(cardCapture?.index === idx ? null : {
                          index: idx, name: `角色 #${idx + 1}`, bindRefs: true,
                        })
                        library.cards.clearError()
                      }}
                    >
                      <BookmarkPlus /> 存为角色卡
                    </button>
                  </div>
                </div>

                {effectivePos && (
                  <div className="coord-inputs-row">
                    {(['x', 'y'] as const).map((axis) => (
                      <label key={axis}>
                        <span>{axis.toUpperCase()} 坐标</span>
                        <input
                          type="number"
                          aria-label={`角色 #${idx + 1} ${axis.toUpperCase()} 坐标`}
                          min={eff.effectiveV5 ? 0 : 0.1}
                          max={eff.effectiveV5 ? 1 : 0.9}
                          step={eff.effectiveV5 ? 0.01 : 0.2}
                          value={effectivePos[axis]}
                          onChange={(e) => {
                            const value = e.target.valueAsNumber
                            if (Number.isFinite(value)) setCharacterCoord(idx, { ...effectivePos, [axis]: value })
                          }}
                        />
                      </label>
                    ))}
                  </div>
                )}

                {cardCapture?.index === idx && (
                  <form className="save-card-inline" onSubmit={(e) => {
                    e.preventDefault()
                    void confirmSaveCard(idx)
                  }}>
                    <input
                      aria-label={`角色 #${idx + 1} 角色卡名称`}
                      placeholder="输入角色卡名称"
                      disabled={saving}
                      value={cardCapture.name}
                      onChange={(e) => setCardCapture({ ...cardCapture, name: e.target.value })}
                    />
                    {activeRefs > 0 && (
                      <label className="checkbox-row">
                        <input type="checkbox" checked={cardCapture.bindRefs} disabled={saving}
                          onChange={(e) => setCardCapture({ ...cardCapture, bindRefs: e.target.checked })} />
                        同时保存已启用的参考图和 Vibe（{activeRefs}）
                      </label>
                    )}
                    {!char.prompt.trim() && <p className="subtle-note">请先填写角色正向提示词。</p>}
                    {char.outfit && <p className="subtle-note">同时保存穿搭：{char.outfit.name}</p>}
                    {library.cards.error && <p className="message" role="alert">{library.cards.error}</p>}
                    <button
                      type="submit"
                      className="outline sm"
                      disabled={saving || !cardCapture.name.trim() || !char.prompt.trim()}
                    >
                      确认保存角色卡
                    </button>
                  </form>
                )}
                <PromptEditor
                  id={`char-prompt-${idx}`}
                  label={`角色 #${idx + 1} 正向提示词`}
                  shortLabel={`#${idx + 1} 正向提示词`}
                  rows={2}
                  placeholder="1girl, white_hair, blue_eyes, school_uniform"
                  value={char.prompt}
                  model={recipe.model}
                  furryMode={recipe.furryMode}
                  client={client}
                  onChange={(val) => updateCharacter(idx, { prompt: val })}
                  onRegisterInserter={onRegisterInserter}
                  actions={(readSelection) => (
                    <div className="wardrobe-actions">
                      <select aria-label={`角色 #${idx + 1} 选择穿搭`} value="" disabled={!outfits.length}
                        onChange={(e) => {
                          const outfit = outfits.find((p) => p.id === e.target.value)
                          if (outfit) onChangeRecipe((prev) => applyTextPreset(prev, outfit, idx))
                        }}>
                        <option value="" disabled>{outfits.length
                          ? (char.outfit ? '衣橱 · 更换穿搭' : '衣橱 · 选择穿搭')
                          : library.presets.status === 'ready' ? '衣橱暂无穿搭' : '衣橱未载入'}</option>
                        {outfits.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                      </select>
                      <button type="button" className="chip-btn" aria-label={`角色 #${idx + 1} 存入衣橱`}
                        title="选中服装片段后保存，未选中时手动填写"
                        onClick={() => library.editPreset(newPreset('outfit', readSelection()))}>
                        <Shirt /> 存入衣橱
                      </button>
                    </div>
                  )}
                />

                {char.outfit && (
                  <OutfitSnapshot outfit={char.outfit} index={idx} medium={eff.effectiveMedium}
                    onRemove={() => updateCharacter(idx, { outfit: null })} />
                )}

                {!eff.effectiveMedium && (
                  <PromptEditor
                    id={`char-uc-${idx}`}
                    label={`角色 #${idx + 1} 反向词 (UC)`}
                    shortLabel={`#${idx + 1} 反向词`}
                    rows={1}
                    placeholder="仅对该角色生效（可选）"
                    value={char.uc}
                    model={recipe.model}
                    furryMode={recipe.furryMode}
                    client={client}
                    onChange={(val) => updateCharacter(idx, { uc: val })}
                    onRegisterInserter={onRegisterInserter}
                  />
                )}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
