import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPreviewIpc, type StudioIpc } from '../lib/ipc'
import { applyCharacterCard, applyTextPreset, makeCharacterCard, newPreset } from '../lib/library'
import { createDefaultRecipe } from '../lib/recipe'
import type { GenerationRecipe, XySweepSpec } from '../types/domain'

async function enqueue(client: StudioIpc, recipe: GenerationRecipe) {
  const estimate = await client.estimateCost(recipe)
  await client.enqueueGeneration(recipe, 1, estimate.allowPaidSpendToken)
}

describe('Browser library and queue', () => {
  afterEach(() => { vi.useRealTimers() })

  it('preserves authored text, limits NOCASE to each preset kind and rejects stale edits', async () => {
    const client = createPreviewIpc()
    const raw = '  1.25::ink::,\n__sky__, ||day|night||, '
    const draft = { ...newPreset('prompt', raw, ' blur,\n'), name: '  Ink · É  ' }
    const saved = await client.upsertTextPreset(draft)
    expect(saved).toEqual({ ...draft, name: 'Ink · É', id: expect.any(String) })
    await expect(client.upsertTextPreset({ ...draft, name: 'ink · É' })).rejects.toMatchObject({ code: 'Validation' })
    await expect(client.upsertTextPreset({ ...saved, kind: 'outfit' })).rejects.toMatchObject({ code: 'NotFound' })
    const otherKind = await client.upsertTextPreset({ ...draft, kind: 'outfit' })
    const differentAccent = await client.upsertTextPreset({ ...draft, name: 'Ink · é' })
    await client.deleteTextPreset(saved.id)
    await expect(client.upsertTextPreset(saved)).rejects.toMatchObject({ code: 'NotFound' })
    expect(await client.listTextPresets()).toEqual([otherKind, differentAccent])
    expect(await client.listQueue()).toEqual([])
  })

  it('keeps legacy library names case-sensitive and preserves the original snippet text', async () => {
    const client = createPreviewIpc()
    const recipe = createDefaultRecipe()
    for (const name of ['Ink', 'ink']) {
      const snippet = { id: '', name, text: '  pigment,\n' }
      const saved = await client.upsertSnippet(snippet)
      expect(saved.text).toBe(snippet.text)
      const wildcard = await client.upsertWildcard({ id: '', name, entries: ['blue'] })
      wildcard.entries[0] = 'modified'
      await client.upsertCharacterCard(makeCharacterCard(recipe, name,
        { prompt: 'ink', uc: '', enabled: true, position: null }, 'none'))
    }
    expect(await client.listSnippets()).toHaveLength(2)
    expect((await client.listWildcards()).map((w) => w.entries)).toEqual([['blue'], ['blue']])
    expect(await client.listCharacterCards()).toHaveLength(2)
  })

  it.each([
    { enabled: false, model: 'nai-diffusion-5-full-medium', negative: '', uc: '' },
    { enabled: true, model: 'nai-diffusion-5-full', negative: 'noise', uc: 'hat, gloves' },
  ])('resolves mounted order and a saved outfit exactly once with reference enabled=$enabled', async ({
    enabled, model, negative, uc,
  }) => {
    vi.useFakeTimers()
    const client = createPreviewIpc()
    const a = await client.upsertSnippet({ id: '', name: 'A', text: 'moon' })
    const b = await client.upsertSnippet({ id: '', name: 'B', text: 'snow' })
    await client.upsertWildcard({ id: '', name: 'fabric', entries: ['||red|blue|| coat'] })
    await client.upsertWildcard({ id: '', name: 'layer', entries: ['__ fabric __'] })
    await client.upsertWildcard({ id: '', name: 'avoid', entries: ['gloves'] })
    const outfit = await client.upsertTextPreset({ ...newPreset('outfit', '__layer__', '__avoid__'), name: '私有穿搭名' })
    const recipe = createDefaultRecipe('nai-diffusion-5-full-medium')
    recipe.prompt = 'night, '
    recipe.negativePrompt = 'noise'
    recipe.snippetIds = [b.id, a.id]
    recipe.preciseReferences = [{
      enabled, imageBase64: 'AA==', kind: 'character', strength: 0.5, fidelity: 1, preferSameOutfit: false,
    }]
    const character = { prompt: '1girl, silver hair, ', uc: 'hat', enabled: true, position: { x: 0.3, y: 0.5 } }
    const dressed = applyTextPreset({ ...recipe, characters: [character] }, outfit, 0)
    await client.upsertCharacterCard(makeCharacterCard(recipe, 'winter', dressed.characters[0], 'none'))
    await client.upsertTextPreset({ ...outfit, prompt: 'changed' })
    await client.deleteTextPreset(outfit.id)
    const [saved] = await client.listCharacterCards()
    const restored = applyCharacterCard(recipe, saved)
    if (typeof restored === 'string') throw new Error(restored)
    restored.characters.push({ ...character, enabled: false })
    await enqueue(client, restored)
    vi.spyOn(Math, 'random').mockReturnValue(0.75)
    await vi.runAllTimersAsync()

    const [image] = await client.listArchivedImages()
    expect(image.model).toBe(model)
    expect(image.resolved).toEqual({
      prompt: 'night, snow, moon', negativePrompt: negative, seed: expect.any(Number),
      characters: [{ ...character, prompt: 'girl, silver hair, blue coat', uc }],
    })
    expect(image.tags).toContain('blue coat')
    const copy = await client.getArchivedRecipe(image.id)
    expect(copy).toEqual(restored)
    copy.characters[0].outfit = null
    expect(await client.getArchivedRecipe(image.id)).toEqual(restored)
  })

  it.each([false, true])('removes private inputs from the XY base with reference enabled=%s', async (enabled) => {
    vi.useFakeTimers()
    const client = createPreviewIpc()
    const base = createDefaultRecipe()
    base.effort = 'medium'
    base.steps = 14
    base.prompt = ' snow '
    base.negativePrompt = 'noise'
    base.img2img = { imageBase64: 'AA==', strength: 0.7, noise: 0 }
    base.preciseReferences.push({
      enabled, imageBase64: 'AA==', kind: 'character', strength: 0.5, fidelity: 1, preferSameOutfit: false,
    })
    base.vibes.push(await client.prepareVibeFromImage('AA==', 'local', 1, 0.7))
    await client.upsertWildcard({ id: '', name: 'coat', entries: ['blue coat'] })
    base.characters = [{
      prompt: 'hair', uc: 'hat', position: null, enabled: true,
      outfit: { name: 'local', prompt: '__coat__', negativePrompt: '||gloves|scarf||' },
    }]
    const spec: XySweepSpec = {
      recipe: base, x: { parameter: 'effort', values: ['medium', 'high'] }, y: null,
    }
    const estimate = await client.estimateXyCost(spec)
    await client.enqueueXySweep(spec, estimate.allowPaidSpendToken)
    await vi.runAllTimersAsync()
    const [grid, high, medium] = await client.listArchivedImages()
    expect(grid.model).toBe(enabled ? 'nai-diffusion-5-full' : 'nai-diffusion-5-full-medium')
    expect(grid.resolved).toEqual({
      prompt: 'xy-grid, snow', negativePrompt: 'noise', seed: high.seed,
      characters: [{ prompt: 'hair, __coat__', uc: 'hat, ||gloves|scarf||', position: null, enabled: true }],
    })
    expect(await client.getArchivedRecipe(grid.id)).toEqual({
      ...base, model: grid.model, effort: enabled ? 'high' : 'medium', steps: enabled ? 28 : 14, seed: high.seed,
      img2img: null, preciseReferences: [], vibes: [],
    })
    expect(medium.resolved.characters[0].prompt).toBe('hair, blue coat')
    expect(medium.resolved.characters[0].uc).toMatch(enabled ? /^hat, (gloves|scarf)$/ : /^$/)
    expect((await client.getArchivedRecipe(medium.id)).preciseReferences).toEqual(base.preciseReferences)
  })

  it.each([true, false])('requires all original XY cells even after removing a completed=%s row', async (completed) => {
    vi.useFakeTimers()
    const client = createPreviewIpc()
    const spec: XySweepSpec = {
      recipe: createDefaultRecipe(), x: { parameter: 'steps', values: ['19', '21'] }, y: null,
    }
    const estimate = await client.estimateXyCost(spec)
    const [first] = await client.enqueueXySweep(spec, estimate.allowPaidSpendToken)
    if (completed) {
      await vi.advanceTimersToNextTimerAsync()
      await vi.advanceTimersToNextTimerAsync()
      expect((await client.listQueue())[0].status).toBe('Completed')
    }
    await client.removeQueueItem(first.id)
    await vi.runAllTimersAsync()
    const images = await client.listArchivedImages()
    expect(images.filter((image) => image.tags.includes('xy-grid'))).toHaveLength(completed ? 1 : 0)
    expect(images).toHaveLength(completed ? 3 : 1)
  })

  it('imports a native XY comment without adding coordinates or stripping authored quality tags', async () => {
    const client = createPreviewIpc()
    const comment = {
      prompt: 'xy-grid, snow, very aesthetic, masterpiece, no text', uc: 'noise',
      model: 'nai-diffusion-5-full-medium', tag_hint_qt: 0, tag_hint_uc_preset: 0,
      characterPrompts: [{ prompt: 'hair, __coat__', uc: 'hat, scarf', center: null, enabled: false }],
    }
    const payload = btoa(JSON.stringify({ Comment: JSON.stringify(comment) }))
    const { recipe } = await client.reverseImportImage(payload)
    expect(recipe).toMatchObject({
      prompt: comment.prompt, negativePrompt: comment.uc, qualityTags: 'none', ucPreset: 'none',
      model: comment.model, effort: 'medium',
    })
    expect(recipe.characters).toEqual([{ prompt: 'hair, __coat__', uc: 'hat, scarf', position: null, enabled: false }])
  })

  it('leaves unknown and cyclic tokens intact and treats substitution characters as literal text', async () => {
    vi.useFakeTimers()
    const client = createPreviewIpc()
    await client.upsertWildcard({ id: '', name: 'a', entries: ['__b__'] })
    await client.upsertWildcard({ id: '', name: 'b', entries: ['__a__'] })
    await client.upsertWildcard({ id: '', name: 'trim', entries: ['silver $&'] })
    await enqueue(client, { ...createDefaultRecipe(), prompt: '__a__, __b__, __trim__, __unknown__' })
    await vi.runAllTimersAsync()
    expect((await client.listArchivedImages())[0].resolved.prompt).toBe('__a__, __b__, silver $&, __unknown__')
  })

  it('fails only the affected run when a mounted snippet disappears before the worker starts', async () => {
    vi.useFakeTimers()
    const client = createPreviewIpc()
    const saved = await client.upsertSnippet({ id: '', name: 'mount', text: 'snow' })
    const recipe = createDefaultRecipe()
    await enqueue(client, { ...recipe, snippetIds: [saved.id] })
    await client.deleteSnippet(saved.id)
    await enqueue(client, recipe)
    await vi.runAllTimersAsync()
    expect((await client.listQueue()).map((q) => q.status)).toEqual(['Failed', 'Completed'])
    expect(await client.listArchivedImages()).toHaveLength(1)
  })

  it('recognizes saved XY snippet IDs and explicit literals at estimation and enqueue time', async () => {
    vi.useFakeTimers()
    const client = createPreviewIpc()
    const item = await client.upsertSnippet({ id: 'saved', name: '水彩', text: 'watercolor' })
    const spec: XySweepSpec = {
      recipe: { ...createDefaultRecipe(), prompt: 'rain,' },
      x: { parameter: 'snippet', values: ['saved', 'id:saved', 'text:saved', 'text: mist, snow,'] },
      y: null,
    }
    const estimate = await client.estimateXyCost(spec)
    await client.enqueueXySweep(spec, estimate.allowPaidSpendToken)
    await vi.runAllTimersAsync()
    expect((await client.listQueue()).map((q) => 'resolved' in q && q.resolved?.prompt)).toEqual([
      'rain, watercolor', 'rain, watercolor', 'rain, saved', 'rain, mist, snow',
    ])
    await client.deleteSnippet(item.id)
    await expect(client.estimateXyCost(spec)).rejects.toMatchObject({ code: 'NotFound' })
    await expect(client.enqueueXySweep(spec)).rejects.toMatchObject({ code: 'NotFound' })
    expect(await client.listQueue()).toHaveLength(4)
  })

  it('limits nested expansion per active field and never expands inactive Medium outfit negatives', async () => {
    vi.useFakeTimers()
    const client = createPreviewIpc()
    await client.upsertWildcard({ id: '', name: 'leaf', entries: ['蓝'.repeat(1024)] })
    await client.upsertWildcard({ id: '', name: 'large', entries: ['__leaf__,'.repeat(350)] })
    const recipe = createDefaultRecipe()
    recipe.characters.push({
      prompt: 'hair', uc: '', enabled: true, position: null,
      outfit: { name: 'layer', prompt: 'coat', negativePrompt: '__large__' },
    })
    await enqueue(client, recipe)
    await enqueue(client, { ...recipe, effort: 'medium' })
    await vi.runAllTimersAsync()
    expect((await client.listQueue()).map((q) => q.status)).toEqual(['Failed', 'Completed'])
    expect((await client.listArchivedImages())[0].resolved.characters[0].uc).toBe('')
  })
})
