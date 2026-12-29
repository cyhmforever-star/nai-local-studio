import { useState } from 'react'
import type { CharacterPrompt, GenerationRecipe } from '../types/domain'
import type { Library } from './useLibrary'

/** The stage and the active recipe strip operate on the same editor instances.
 * A source card can appear several times. Its ID is not an editor key. */
export function useCharacterRows(
  recipe: GenerationRecipe,
  library: Library,
  onChangeRecipe: (update: (prev: GenerationRecipe) => GenerationRecipe) => void,
) {
  const [selectedIdx, setSelectedIdx] = useState(0)
  const [survivingKeys, setSurvivingKeys] = useState<number[]>([])
  // New rows only append. App remounts the inspector for a replaced cast.
  const rowKeys = [...survivingKeys]
  while (rowKeys.length < recipe.characters.length) rowKeys.push((rowKeys.at(-1) ?? -1) + 1)

  // V4.5 can disable the selected seventh character. Keep grid operations on
  // a visible target, leaving disabled drafts intact.
  const boundedIdx = Math.min(selectedIdx, Math.max(0, recipe.characters.length - 1))
  const firstEnabled = recipe.characters.findIndex(c => c.enabled)
  const activeIdx = recipe.characters[boundedIdx]?.enabled || firstEnabled < 0 ? boundedIdx : firstEnabled

  function removeCharacter(idx: number) {
    if (library.cards.busy || !recipe.characters[idx]) return
    setSurvivingKeys(rowKeys.filter((_, i) => i !== idx))
    library.setCardCapture(draft => {
      if (!draft || draft.index === idx) return null
      return draft.index > idx ? { ...draft, index: draft.index - 1 } : draft
    })
    const nextIndex = activeIdx > idx ? activeIdx - 1 : activeIdx
    setSelectedIdx(Math.max(0, Math.min(nextIndex, recipe.characters.length - 2)))
    onChangeRecipe(prev => ({
      ...prev,
      characters: prev.characters.filter((_, i) => i !== idx),
    }))
  }

  return { rowKeys, activeIdx, setSelectedIdx, removeCharacter }
}

export type CharacterRows = ReturnType<typeof useCharacterRows>

export function characterName(character: CharacterPrompt) {
  return character.sourceCard?.name || character.prompt.trim().slice(0, 36) || '未填写'
}

export function jumpToEditor(id: string) {
  const editor = document.getElementById(id)
  editor?.focus({ preventScroll: true })
  editor?.scrollIntoView?.({ block: 'center' })
}
