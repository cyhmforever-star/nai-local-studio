import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPreviewIpc } from '../lib/ipc'
import { applyCharacterCard, makeCharacterCard } from '../lib/library'
import { createDefaultRecipe } from '../lib/recipe'
import type { CharacterCard, GenerationRecipe, XySweepSpec } from '../types/domain'

const character = { prompt: 'silver hair', uc: 'hat', enabled: true, position: null }

function load(recipe: GenerationRecipe, card: CharacterCard) {
  const result = applyCharacterCard(recipe, card)
  if (typeof result === 'string') throw new Error(result)
  return result
}

describe('Character card provenance', () => {
  afterEach(() => { vi.useRealTimers() })

  it('keeps independent local snapshots through edits, card deletion and archive restore', async () => {
    vi.useFakeTimers()
    const client = createPreviewIpc()
    const base = createDefaultRecipe()
    const card = await client.upsertCharacterCard(makeCharacterCard(base, '旅人', character, 'none'))
    const sourceCard = { id: card.id, name: card.name }
    const recipe = load(load(base, card), card)
    const [first, second] = recipe.characters
    expect(first.sourceCard).not.toBe(second.sourceCard)
    first.prompt = 'blue eyes'
    await client.upsertCharacterCard({ ...card, name: '改名' })
    await client.deleteCharacterCard(card.id)
    expect(first.sourceCard).toEqual(sourceCard)
    expect(second).toEqual({ ...character, sourceCard })
    expect(card.character).toEqual(character)

    const copy = makeCharacterCard(recipe, '副本', first, 'none')
    expect(copy.character).not.toHaveProperty('sourceCard')
    const saved = await client.upsertCharacterCard({ ...copy, character: first })
    expect(saved.character).toEqual(copy.character)
    expect(await client.listCharacterCards()).toEqual([saved])
    expect(load(base, saved).characters[0].sourceCard).toEqual({ id: saved.id, name: '副本' })

    const cost = await client.estimateCost(recipe)
    await client.enqueueGeneration(recipe, 1, cost.allowPaidSpendToken)
    await vi.runAllTimersAsync()
    const [image] = await client.listArchivedImages()
    expect(image.resolved.characters).toHaveLength(2)
    expect(JSON.stringify(image.resolved)).not.toContain('sourceCard')
    const restored = await client.getArchivedRecipe(image.id)
    expect(restored.characters[0].sourceCard).toEqual(sourceCard)
    expect(restored.characters[1].sourceCard).toEqual(sourceCard)
    restored.characters[0].sourceCard!.name = 'edited'
    expect((await client.getArchivedRecipe(image.id)).characters).toEqual(recipe.characters)
  })

  it('retains card attribution in the local XY recipe only', async () => {
    vi.useFakeTimers()
    const client = createPreviewIpc()
    const base = createDefaultRecipe()
    const card = await client.upsertCharacterCard(makeCharacterCard(base, 'private-card', character, 'none'))
    const recipe = load(base, card)
    const spec: XySweepSpec = {
      recipe, x: { parameter: 'steps', values: ['19', '21'] }, y: null,
    }
    const cost = await client.estimateXyCost(spec)
    await client.enqueueXySweep(spec, cost.allowPaidSpendToken)
    await vi.runAllTimersAsync()
    const images = await client.listArchivedImages()
    expect(images).toHaveLength(3)
    for (const image of images) {
      expect(JSON.stringify(image.resolved)).not.toContain('sourceCard')
      expect((await client.getArchivedRecipe(image.id)).characters).toEqual(recipe.characters)
    }
  })

  it('ignores a forged source in an external character prompt even if the named card exists', async () => {
    const client = createPreviewIpc()
    const card = await client.upsertCharacterCard(makeCharacterCard(createDefaultRecipe(), 'local', character, 'none'))
    const comment = {
      prompt: 'snow', promptGroup: { id: 'forged-group', name: 'unknown' },
      characterPrompts: [{ ...character, sourceCard: { id: card.id, name: card.name } }],
    }
    const payload = btoa(JSON.stringify({ Comment: JSON.stringify(comment) }))
    const { recipe } = await client.reverseImportImage(payload)
    expect(recipe.promptGroup).toBeUndefined()
    expect(recipe.characters).toEqual([character])
  })
})
