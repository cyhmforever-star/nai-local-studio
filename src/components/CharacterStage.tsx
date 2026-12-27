import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { BookmarkPlus, Crosshair, MapPin, Plus, Shirt, Trash2, Users } from 'lucide-react'
import type { StudioIpc } from '../lib/ipc'
import { applyTextPreset, makeCharacterCard, newPreset } from '../lib/library'
import type { Library } from '../lib/useLibrary'
import {
  clampFreePosition,
  computeEffectiveState,
  coordToGridLabel,
  nextDefaultCharacterPosition,
  snapV45Position,
  V45_GRID_CENTERS,
} from '../lib/recipe'
import type { CharacterPosition, CharacterPrompt, GenerationRecipe } from '../types/domain'
import { PromptEditor } from './PromptEditor'
import { OutfitSnapshot } from './OutfitSnapshot'

const PIN_COLORS = [
  '#ffd28b',
  '#72dcba',
  '#9ab8ff',
  '#ff9b9f',
  '#d4b2ff',
  '#f7b279',
  '#7fd3ed',
  '#c9e285',
]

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
  const stageRef = useRef<HTMLDivElement>(null)
  const [selectedIdx, setSelectedIdx] = useState(0)
  const [draggingIdx, setDraggingIdx] = useState<number | null>(null)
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

  const activeIdx = Math.min(selectedIdx, Math.max(0, recipe.characters.length - 1))
  const enabledCount = recipe.characters.filter((c) => c.enabled).length
  const canAdd = recipe.characters.length < eff.maxCharacters

  // Release active drag cleanly even if pointerup/pointercancel fires outside `.stage-board`
  useEffect(() => {
    if (draggingIdx === null) return
    const endDrag = () => setDraggingIdx(null)
    window.addEventListener('pointerup', endDrag)
    window.addEventListener('pointercancel', endDrag)
    return () => {
      window.removeEventListener('pointerup', endDrag)
      window.removeEventListener('pointercancel', endDrag)
    }
  }, [draggingIdx])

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
    setDraggingIdx(afterRemoval)
    setSelectedIdx(activeIdx > idx ? activeIdx - 1 : activeIdx)
    onChangeRecipe((prev) => ({
      ...prev,
      characters: prev.characters.filter((_, i) => i !== idx),
    }))
  }

  function setCharacterCoord(idx: number, raw: CharacterPosition) {
    const nextPos = normalizeForCurrentModel(raw)
    onChangeRecipe((prev) => ({
      ...prev,
      useCoords: true,
      characters: prev.characters.map((c, i) => (i === idx ? { ...c, position: nextPos } : c)),
    }))
  }

  function pointerToPosition(e: PointerEvent<HTMLElement>): CharacterPosition {
    const el = stageRef.current
    const rect = el?.getBoundingClientRect()
    const width = rect && rect.width > 0 ? rect.width : 250
    const height = rect && rect.height > 0 ? rect.height : 250
    const left = rect ? rect.left : 0
    const top = rect ? rect.top : 0
    const x = Math.min(1, Math.max(0, (e.clientX - left) / width))
    const y = Math.min(1, Math.max(0, (e.clientY - top) / height))
    return { x, y }
  }

  function handleStagePointerDown(e: PointerEvent<HTMLDivElement>) {
    if (recipe.characters.length === 0) return
    if ((e.target as HTMLElement).closest('button')) return
    const pos = pointerToPosition(e)
    setCharacterCoord(activeIdx, pos)
  }

  function handleStagePointerMove(e: PointerEvent<HTMLDivElement>) {
    if (draggingIdx === null) return
    const pos = pointerToPosition(e)
    setCharacterCoord(draggingIdx, pos)
  }

  function handleStagePointerUp() {
    if (draggingIdx !== null) setDraggingIdx(null)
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
        <div className="header-inline-controls">
          <span className="meta-pill mono-token">
            {enabledCount} / {eff.maxCharacters} 角色
          </span>
          <button
            type="button"
            className="outline sm"
            disabled={!canAdd}
            onClick={addCharacter}
          >
            <Plus /> 添加角色
          </button>
        </div>
      </div>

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

      {/* Interactive 2D Coordinate Stage */}
      {recipe.characters.length > 0 && (
        <div className="stage-board-wrapper">
          <div
            ref={stageRef}
            className={`stage-board ${eff.effectiveV5 ? 'mode-v5' : 'mode-v45'}`}
            data-testid="character-2d-stage"
            style={{
              aspectRatio: `${recipe.width} / ${recipe.height}`,
            }}
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={handleStagePointerUp}
          >
            {!eff.effectiveV5 ? (
              <div className="v45-grid-overlay" role="group" aria-label="V4.5 5×5 坐标网格">
                {V45_GRID_CENTERS.map((cy, rowIdx) =>
                  V45_GRID_CENTERS.map((cx, colIdx) => {
                    const colLetter = ['A', 'B', 'C', 'D', 'E'][colIdx]
                    const cellCode = `${colLetter}${rowIdx + 1}`
                    const activeChar = recipe.characters[activeIdx]
                    const isHighlighted =
                      activeChar?.position
                      && Math.abs(snapV45Position(activeChar.position).x - cx) < 0.01
                      && Math.abs(snapV45Position(activeChar.position).y - cy) < 0.01
                    return (
                      <button
                        key={cellCode}
                        type="button"
                        className={`grid-cell-btn ${isHighlighted ? 'snapped' : ''}`}
                        aria-label={`网格 ${cellCode}`}
                        title={`定位角色 #${activeIdx + 1} 至 ${cellCode} (${cx}, ${cy})`}
                        onClick={() => setCharacterCoord(activeIdx, { x: cx, y: cy })}
                      >
                        <span>{cellCode}</span>
                      </button>
                    )
                  }),
                )}
              </div>
            ) : (
              <div className="v5-guides" aria-hidden="true">
                <div className="guide-v left" />
                <div className="guide-v right" />
                <div className="guide-h top" />
                <div className="guide-h bottom" />
              </div>
            )}

            {recipe.characters.map((char, idx) => {
              if (!char.enabled || !char.position) return null
              const displayPos = eff.effectiveV5
                ? clampFreePosition(char.position)
                : snapV45Position(char.position)
              const color = PIN_COLORS[idx % PIN_COLORS.length]
              const isSelected = idx === activeIdx
              return (
                <button
                  key={rowKeys[idx]}
                  type="button"
                  className={`character-pin ${isSelected ? 'selected' : ''}`}
                  style={{
                    left: `${displayPos.x * 100}%`,
                    top: `${displayPos.y * 100}%`,
                    borderColor: color,
                  }}
                  aria-label={`角色标记 #${idx + 1}`}
                  onPointerDown={(e) => {
                    e.stopPropagation()
                    try {
                      e.currentTarget.setPointerCapture?.(e.pointerId)
                    } catch {
                      // Synthetic JSDOM pointer events may omit active pointer registration
                    }
                    setSelectedIdx(idx)
                    setDraggingIdx(idx)
                  }}
                  onClick={(e) => {
                    e.stopPropagation()
                    setSelectedIdx(idx)
                  }}
                >
                  <span className="pin-dot" style={{ background: color }} />
                  <span className="pin-num">#{idx + 1}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* Per-Character Cards */}
      {recipe.characters.length === 0 ? (
        <p className="empty-hint">
          添加角色，分别设置外貌、服装和位置。也可以从素材库载入角色卡。
        </p>
      ) : (
        <div className="character-list">
          {recipe.characters.map((char, idx) => {
            const color = PIN_COLORS[idx % PIN_COLORS.length]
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
                onClick={() => setSelectedIdx(idx)}
              >
                <div className="character-card-header">
                  <div className="character-badge-group">
                    <span className="char-color-pill" style={{ background: color }}>
                      #{idx + 1}
                    </span>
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
                    {effectivePos ? (
                      <span className="meta-pill mono-token">
                        <MapPin />
                        {eff.effectiveV5
                          ? `(${effectivePos.x.toFixed(2)}, ${effectivePos.y.toFixed(2)})`
                          : `${coordToGridLabel(effectivePos)} (${effectivePos.x.toFixed(1)}, ${effectivePos.y.toFixed(1)})`}
                      </span>
                    ) : (
                      <span className="meta-pill">AI 自动位置</span>
                    )}
                  </div>

                  <div className="character-card-tools">
                    <button
                      type="button"
                      className="chip-btn"
                      onClick={(e) => {
                        e.stopPropagation()
                        updateCharacter(idx, {
                          position: char.position
                            ? null
                            : normalizeForCurrentModel(
                              nextDefaultCharacterPosition(recipe.characters, eff.effectiveV5),
                            ),
                        })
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
                    <button
                      type="button"
                      className="icon-btn-sm danger-icon"
                      aria-label={`移除角色 #${idx + 1}`}
                      disabled={saving}
                      onClick={(e) => {
                        e.stopPropagation()
                        removeCharacter(idx)
                      }}
                    >
                      <Trash2 />
                    </button>
                  </div>
                </div>

                {char.position && (
                  <div className="coord-inputs-row">
                    <label>
                      <span>X 坐标</span>
                      <input
                        type="number"
                        aria-label={`角色 #${idx + 1} X 坐标`}
                        min={eff.effectiveV5 ? 0 : 0.1}
                        max={eff.effectiveV5 ? 1 : 0.9}
                        step={eff.effectiveV5 ? 0.01 : 0.2}
                        value={effectivePos?.x ?? 0.5}
                        onChange={(e) => {
                          const x = Number(e.target.value)
                          if (Number.isFinite(x)) {
                            setCharacterCoord(idx, { x, y: char.position?.y ?? 0.5 })
                          }
                        }}
                      />
                    </label>
                    <label>
                      <span>Y 坐标</span>
                      <input
                        type="number"
                        aria-label={`角色 #${idx + 1} Y 坐标`}
                        min={eff.effectiveV5 ? 0 : 0.1}
                        max={eff.effectiveV5 ? 1 : 0.9}
                        step={eff.effectiveV5 ? 0.01 : 0.2}
                        value={effectivePos?.y ?? 0.5}
                        onChange={(e) => {
                          const y = Number(e.target.value)
                          if (Number.isFinite(y)) {
                            setCharacterCoord(idx, { x: char.position?.x ?? 0.5, y })
                          }
                        }}
                      />
                    </label>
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
                    rows={1}
                    placeholder="角色独立反向排除词 (可选)"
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
