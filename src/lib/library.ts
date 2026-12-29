import type { CharacterCard, CharacterPrompt, GenerationRecipe, Outfit, TextPreset, VibeItem } from '../types/domain'
import { appendPrompt, computeEffectiveState, MAX_REFERENCES } from './recipe'

export type ReferenceBinding = 'keep' | 'current' | 'none'

export const presetLabels = { artist: '画师串', prompt: '提示词组', outfit: '穿搭' } as const

/** Updating or renaming a row keeps its position within this library session. */
export function withSavedItem<T extends { id: string }>(items: readonly T[], saved: T): T[] {
  const index = items.findIndex(item => item.id === saved.id)
  const next = items.slice()
  next[index < 0 ? next.length : index] = saved
  return next
}

export function newPreset(kind: TextPreset['kind'], prompt = '', negativePrompt = ''): TextPreset {
  return { id: '', kind, name: '', prompt, negativePrompt }
}

export function validPreset(preset: TextPreset): boolean {
  if (!preset.name.trim()) return false
  const positive = /[^,\s]/.test(preset.prompt)
  switch (preset.kind) {
    case 'artist': return positive && !preset.negativePrompt
    case 'prompt': return positive || /[^,\s]/.test(preset.negativePrompt)
    case 'outfit': return positive
    default: return false
  }
}

export function outfitSnapshot({ name, prompt, negativePrompt }: Outfit): Outfit {
  return { name, prompt, negativePrompt }
}

export function applyTextPreset(
  recipe: GenerationRecipe,
  preset: TextPreset,
  target?: number,
): GenerationRecipe {
  if (preset.kind === 'artist') return { ...recipe, prompt: appendPrompt(recipe.prompt, preset.prompt), promptGroup: undefined }
  if (preset.kind === 'prompt') return {
    ...recipe, prompt: preset.prompt, negativePrompt: preset.negativePrompt,
    promptGroup: { id: preset.id, name: preset.name },
  }
  if (target === undefined || !recipe.characters[target]) return recipe
  return {
    ...recipe,
    characters: recipe.characters.map((c, index) => index === target ? { ...c, outfit: outfitSnapshot(preset) } : c),
  }
}

/** Only an instantiated character in an editable recipe has card provenance. */
export function withoutCardSource({ sourceCard: _, ...character }: CharacterPrompt): CharacterPrompt {
  return character
}

/** A card owns a snapshot; editing text must not rebind to an unrelated live recipe. */
export function makeCharacterCard(
  recipe: GenerationRecipe,
  name: string,
  character: CharacterPrompt,
  binding: ReferenceBinding,
  original?: CharacterCard,
): CharacterCard {
  const source = binding === 'keep' ? original : undefined
  return structuredClone({
    id: original?.id ?? '',
    name: name.trim(),
    character: withoutCardSource(character),
    preciseReferences: binding === 'current'
      ? recipe.preciseReferences.filter((r) => r.enabled)
      : source?.preciseReferences ?? [],
    vibes: binding === 'current' ? recipe.vibes.filter((v) => v.enabled) : source?.vibes ?? [],
  })
}

// Match Rust's VibeItem equality for old records without IDs. Encoding object
// key order is immaterial, and comparing fields avoids serializing source PNGs.
function sameVibe(a: VibeItem, b: VibeItem): boolean {
  if (a.id || b.id) return a.id === b.id
  return a.name === b.name && a.enabled === b.enabled && a.strength === b.strength
    && a.informationExtracted === b.informationExtracted && a.imageBase64 === b.imageBase64
    && a.thumbnail === b.thumbnail && a.mask === b.mask && a.encodings.length === b.encodings.length
    && a.encodings.every((item, i) => {
      const other = b.encodings[i]
      return item.model === other.model && item.paramsSha256 === other.paramsSha256
        && item.encoding === other.encoding
    })
}

/** Mirror the native binding identity rules. A partial load can change the cost of the wrong image. */
export function applyCharacterCard(recipe: GenerationRecipe, card: CharacterCard): GenerationRecipe | string {
  const { maxCharacters } = computeEffectiveState(recipe)
  if (recipe.characters.length >= maxCharacters) {
    return `当前模型最多载入 ${maxCharacters} 名角色。请先移除一名角色。`
  }
  const preciseReferences = [...recipe.preciseReferences]
  for (const ref of card.preciseReferences) {
    if (!preciseReferences.some((r) => r.kind === ref.kind && r.imageBase64 === ref.imageBase64)) {
      preciseReferences.push(structuredClone(ref))
    }
  }
  const vibes = [...recipe.vibes]
  for (const vibe of card.vibes) {
    if (!vibes.some((v) => sameVibe(v, vibe))) vibes.push(structuredClone(vibe))
  }
  if (preciseReferences.length > MAX_REFERENCES || vibes.length > MAX_REFERENCES) {
    return `载入后精准参考或 Vibe 将超过 ${MAX_REFERENCES} 个，未更改配方。`
  }
  return {
    ...recipe,
    characters: [...recipe.characters, {
      ...structuredClone(card.character), sourceCard: { id: card.id, name: card.name },
    }],
    useCoords: recipe.useCoords || Boolean(card.character.enabled && card.character.position),
    preciseReferences,
    vibes,
  }
}
