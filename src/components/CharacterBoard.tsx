import { useEffect, useRef, type KeyboardEvent, type PointerEvent } from 'react'
import { clampFreePosition, coordToGridLabel, snapV45Position, V45_GRID_CENTERS } from '../lib/recipe'
import type { CharacterPosition, GenerationRecipe } from '../types/domain'

const PIN_COLORS = [
  '#8ebdff', '#72dcba', '#ffd28b', '#ff9b9f', '#d4b2ff', '#f7b279', '#7fd3ed', '#c9e285',
]

export function characterColor(index: number) {
  return PIN_COLORS[index % PIN_COLORS.length]
}

interface BoardProps {
  recipe: GenerationRecipe
  freeform: boolean
  rowKeys: number[]
  activeIdx: number
  onSelect: (index: number) => void
  onPosition: (index: number, position: CharacterPosition) => void
}

function pointerPosition(e: PointerEvent<HTMLDivElement>): CharacterPosition {
  const rect = e.currentTarget.getBoundingClientRect()
  return clampFreePosition({
    x: (e.clientX - rect.left) / (rect.width || 250),
    y: (e.clientY - rect.top) / (rect.height || 250),
  })
}

function nudge(e: KeyboardEvent<HTMLButtonElement>, pos: CharacterPosition, freeform: boolean) {
  if (e.ctrlKey || e.metaKey || e.altKey) return
  const step = freeform ? (e.shiftKey ? 0.1 : 0.01) : 0.2
  const dx = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0
  const dy = e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0
  if (!dx && !dy) return
  e.preventDefault()
  const next = { x: pos.x + dx, y: pos.y + dy }
  return freeform ? clampFreePosition(next) : snapV45Position(next)
}

export function CharacterBoard({ recipe, freeform, rowKeys, activeIdx, onSelect, onPosition }: BoardProps) {
  const drag = useRef<{ index: number; pointerId: number } | null>(null)
  const active = recipe.characters[activeIdx]
  const cell = active.position && coordToGridLabel(active.position)

  // Stop on an out-of-bounds pointer release, window switch or cast change.
  useEffect(() => {
    const endDrag = (event: globalThis.PointerEvent) => {
      if (drag.current?.pointerId === event.pointerId) drag.current = null
    }
    const resetDrag = () => { drag.current = null }
    window.addEventListener('pointerup', endDrag)
    window.addEventListener('pointercancel', endDrag)
    window.addEventListener('blur', resetDrag)
    return () => {
      resetDrag()
      window.removeEventListener('pointerup', endDrag)
      window.removeEventListener('pointercancel', endDrag)
      window.removeEventListener('blur', resetDrag)
    }
  }, [recipe.characters.length, freeform])

  return (
    <div className="stage-board-wrapper">
      <div
        className={`stage-board ${freeform ? 'mode-v5' : 'mode-v45'}`}
        data-testid="character-2d-stage"
        style={{
          aspectRatio: `${recipe.width} / ${recipe.height}`,
          width: `min(100%, ${Math.max(150, 244 * recipe.width / recipe.height)}px)`,
        }}
        onPointerDown={(e) => {
          if (!active.enabled || e.button !== 0 || drag.current || (e.target as HTMLElement).closest('button')) return
          onPosition(activeIdx, pointerPosition(e))
        }}
        onPointerMove={(e) => {
          if (drag.current && drag.current.pointerId === e.pointerId) onPosition(drag.current.index, pointerPosition(e))
        }}
        onLostPointerCapture={(e) => {
          if (drag.current?.pointerId === e.pointerId) drag.current = null
        }}
      >
        {freeform ? (
          <div className="v5-guides" aria-hidden="true">
            <div className="guide-v left" />
            <div className="guide-v right" />
            <div className="guide-h top" />
            <div className="guide-h bottom" />
          </div>
        ) : (
          <div className="v45-grid-overlay" role="group" aria-label="V4.5 5×5 坐标网格">
            {V45_GRID_CENTERS.map((y) =>
              V45_GRID_CENTERS.map((x) => {
                const code = coordToGridLabel({ x, y })
                return (
                  <button
                    key={code}
                    id={`stage-grid-${code}`}
                    type="button"
                    className="grid-cell-btn"
                    aria-label={`网格 ${code}`}
                    aria-pressed={active.enabled && code === cell}
                    disabled={!active.enabled}
                    tabIndex={code === (cell ?? 'C3') ? 0 : -1}
                    title={`定位角色 #${activeIdx + 1} 至 ${code} (${x}, ${y})`}
                    onClick={() => onPosition(activeIdx, { x, y })}
                    onKeyDown={(e) => {
                      const next = nudge(e, { x, y }, false)
                      if (!next) return
                      onPosition(activeIdx, next)
                      document.getElementById(`stage-grid-${coordToGridLabel(next)}`)?.focus()
                    }}
                  >
                    {code}
                  </button>
                )
              }),
            )}
          </div>
        )}

        {recipe.characters.map((char, idx) => {
          if (!char.enabled || !char.position) return null
          const pos = freeform ? clampFreePosition(char.position) : snapV45Position(char.position)
          return (
            <button
              key={rowKeys[idx]}
              type="button"
              className="character-pin"
              style={{ left: `${pos.x * 100}%`, top: `${pos.y * 100}%`, background: characterColor(idx) }}
              aria-label={`角色标记 #${idx + 1}`}
              aria-pressed={idx === activeIdx}
              aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown"
              title={`角色 #${idx + 1} · 拖动或按方向键微调位置`}
              onKeyDown={(e) => {
                const next = nudge(e, pos, freeform)
                if (next) onPosition(idx, next)
              }}
              onPointerDown={(e) => {
                if (e.button !== 0 || drag.current) return
                drag.current = { index: idx, pointerId: e.pointerId }
                try {
                  e.currentTarget.setPointerCapture?.(e.pointerId)
                } catch {
                  // The pointer may have been cancelled before capture.
                  drag.current = null
                }
                onSelect(idx)
              }}
              onClick={() => onSelect(idx)}
            >
              {idx + 1}
            </button>
          )
        })}
      </div>
      <p className="stage-note">
        {!active.enabled ? '已停用全部角色，请先启用需要定位的角色。'
          : recipe.useCoords
            ? `当前选中 #${activeIdx + 1} · 拖动标记或用方向键微调`
            : '已暂停指定位置，移动标记可重新启用'}
      </p>
    </div>
  )
}
