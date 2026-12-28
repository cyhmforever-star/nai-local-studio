import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createDefaultRecipe, estimateCostLocal, priceBatchLocal } from '../lib/recipe'
import type { VibeItem } from '../types/domain'

const recipe = createDefaultRecipe('nai-diffusion-4-5-full')
const image: VibeItem = {
  id: 'source', name: 'source', enabled: true, imageBase64: 'AQIDBA==', thumbnail: null,
  informationExtracted: 0.7, strength: 0.6, mask: 'BAUG', encodings: [],
}
const wrapped: VibeItem = {
  ...image, id: 'other', imageBase64: 'data:image/png;base64,AQID\r\nBA==',
  mask: 'data:image/png;base64,BA\tUG', strength: 0.4,
}
const base = estimateCostLocal(recipe, null).totalAnlas

describe('Vibe batch encoding identity', () => {
  it('charges only the first use of equivalent source bytes and masks, including across requests', () => {
    const first = { ...recipe, vibes: [image, { ...image, imageBase64: wrapped.imageBase64 }] }
    const next = { ...recipe, vibes: [wrapped, { ...image, mask: wrapped.mask }] }
    const { estimate, perItem } = priceBatchLocal([first, next], null)
    expect(estimate.lineItems.find(line => line.label === 'New Vibe encodings'))
      .toMatchObject({ quantity: 1, totalAnlas: 2 })
    expect(perItem).toEqual([base + 2, base])
    // A preview does not populate the native cache.
    expect(estimateCostLocal(next, null).totalAnlas).toBe(base + 2)
  })

  it('keeps distinct sources, models, extraction settings, empty and absent masks separate', () => {
    const { estimate } = priceBatchLocal([
      { ...recipe, vibes: [image, { ...image, imageBase64: 'AQIDBQ==' }, { ...image, informationExtracted: 1 }] },
      { ...recipe, vibes: [{ ...image, mask: null }, { ...image, mask: '' }, { ...image, mask: 'BAUH' }] },
      { ...recipe, model: 'nai-diffusion-4-5-curated', vibes: [image] },
    ], null)
    expect(estimate.lineItems.find(line => line.label === 'New Vibe encodings'))
      .toMatchObject({ quantity: 7, totalAnlas: 14 })
  })

  it('matches attached portable encodings by raw mask and never shares them as a paid result', () => {
    const paramsSha256 = createHash('sha256').update('information_extracted:0.7,mask:' + wrapped.mask).digest('hex')
    const encodings = [{ model: recipe.model, paramsSha256, encoding: 'portable' }]
    const { perItem } = priceBatchLocal([
      { ...recipe, vibes: [{ ...wrapped, encodings }] },
      { ...recipe, vibes: [{ ...image, encodings }, wrapped] },
    ], null)
    expect(perItem).toEqual([base, base + 2])
  })
})
