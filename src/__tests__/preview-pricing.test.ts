import { createHash } from 'node:crypto'
import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPreviewIpc } from '../lib/ipc'
import {
  computeEffectiveState, createDefaultRecipe, estimateCostLocal, expandXyRecipesLocal,
  hasOpus, maxSamplesForPixels, parseXyValues,
} from '../lib/recipe'
import { useCostRecipe } from '../lib/useCostRecipe'
import type { AccountState, GenerationRecipe, PreciseReference, VibeItem, XyAxis, XySweepSpec } from '../types/domain'

const opus: AccountState = {
  tier: 3, active: false, isOpus: true, expiresAt: 4102444800, accountType: 0,
  fixedTrainingStepsLeft: 0, purchasedTrainingSteps: 0, anlasBalance: 0,
  perks: {
    maxPriorityActions: null, startPriority: null, contextTokens: null,
    unlimitedMaxPriority: null, moduleTrainingSteps: null,
  },
  usageBattery: {
    available: true, percent: null, purchasedPercent: null,
    timeUntilNextPercent: null, remaining: null, capacity: null,
  },
}

const v5 = createDefaultRecipe()
const v45 = createDefaultRecipe('nai-diffusion-4-5-full')
const validation = { code: 'Validation' }
const guardrail = { code: 'GuardrailConfirmationRequired' }
const ref: PreciseReference = {
  enabled: true, imageBase64: 'AA==', kind: 'character', strength: 1, fidelity: 1, preferSameOutfit: false,
}
const vibe: VibeItem = {
  id: 'ink', name: 'ink', imageBase64: 'AA==', thumbnail: null, informationExtracted: 0.7,
  strength: 0.6, mask: null, encodings: [], enabled: true,
}
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const variant = { model: v45.model, paramsSha256: sha('information_extracted:0.7'), encoding: 'vector' }

afterEach(() => vi.useRealTimers())

describe('Preview prices use the native generation plan', () => {
  it('rounds each dimension to the nearest 64 before computing area, price and Opus eligibility', async () => {
    const client = createPreviewIpc(opus)
    const down = { ...v5, width: 1055, height: 1024 }
    const up = { ...v5, width: 1056, height: 992 }
    expect(computeEffectiveState(down)).toMatchObject({ pixels: 1048576, withinOpusPixelLimit: true })
    expect(computeEffectiveState(up)).toMatchObject({ pixels: 1088 * 1024, withinOpusPixelLimit: false })
    expect((await client.estimateCost(down)).totalAnlas).toBe(0)
    expect((await client.estimateCost(up)).totalAnlas).toBe(29)
    expect((await createPreviewIpc().estimateCost({ ...v5, width: 831, height: 1234 })).totalAnlas).toBe(26)
    expect(computeEffectiveState({ ...v5, width: 1, height: 31 }).pixels).toBe(64 * 64)
  })

  it('matches the native area bands including both ends of each interval', () => {
    expect([0, 1, 360448, 360449, 409600, 409601, 3145728, 3145729, NaN].map(maxSamplesForPixels))
      .toEqual([0, 8, 8, 6, 6, 4, 4, 0, 0])
  })

  it.each([[512, 735, 8], [640, 640, 6], [640, 672, 4], [2048, 1536, 4]])(
    'limits %d × %d to %d samples after snapping', async (width, height, nSamples) => {
      const client = createPreviewIpc(opus)
      const recipe = { ...v45, width, height, nSamples }
      expect((await client.estimateCost(recipe)).totalAnlas).toBeGreaterThan(0)
      await expect(client.estimateCost({ ...recipe, nSamples: nSamples + 1 })).rejects.toMatchObject(validation)
    },
  )

  it.each<Partial<GenerationRecipe>>([
    { width: 0 }, { height: -1 }, { width: 831.5 }, { height: Infinity },
    { width: 2048, height: 1568 }, { width: 2048, height: 1536, steps: 50 },
    { nSamples: 0 }, { nSamples: 1.5 }, { steps: 0 }, { steps: 51 }, { steps: 23.5 },
    { scale: -1 }, { cfgRescale: 1.1 }, { seed: -1 }, { seed: 10000000000 },
    { img2img: { imageBase64: '', strength: 1, noise: 0 } },
    { img2img: { imageBase64: '', strength: 0.5, noise: NaN } },
    { sampler: 'unknown' }, { model: v45.model, noiseSchedule: 'unknown' },
  ])('rejects invalid estimates and submissions before the guardrail for %j', async (overrides) => {
    const client = createPreviewIpc(opus)
    await client.pauseQueue()
    const recipe = { ...v5, ...overrides }
    await expect(client.estimateCost(recipe)).rejects.toMatchObject(validation)
    await expect(client.enqueueGeneration(recipe, 1)).rejects.toMatchObject(validation)
    expect(await client.listQueue()).toEqual([])
  })

  it('uses the effective effort, including the special 14 → 28 promotion, and charges active references per image', () => {
    const medium = { ...v5, effort: 'medium' as const, steps: 50, sampler: 'ignored' }
    expect(estimateCostLocal({ ...medium, width: 768, height: 1024 }, null).totalAnlas).toBe(11)
    expect(estimateCostLocal(medium, opus).totalAnlas).toBe(0)
    const promoted = {
      ...medium, steps: 14, sampler: 'ddim_v3', nSamples: 2,
      preciseReferences: [ref, ref, { ...ref, enabled: false }], vibes: Array(17).fill(vibe),
    }
    expect(computeEffectiveState(promoted)).toMatchObject({
      effectiveModel: v5.model, effectiveSteps: 28, effectiveSampler: 'k_euler_ancestral',
      vibesSuspended: true, promotedToHigh: true,
    })
    expect(estimateCostLocal(promoted, opus)).toMatchObject({
      totalAnlas: 80, lineItems: [
        { quantity: 2, unitAnlas: 30, totalAnlas: 60 },
        { quantity: 4, unitAnlas: 5, totalAnlas: 20 },
      ],
    })
    expect(estimateCostLocal({ ...promoted, nSamples: 1 }, opus).totalAnlas).toBe(10)
    expect(estimateCostLocal({ ...promoted, nSamples: 1, steps: 29 }, opus).totalAnlas).toBe(40)
  })

  it('scales Img2Img before the per-sample ceiling and keeps surcharges outside that ceiling', () => {
    const img2img = { imageBase64: '', strength: 0.5, noise: 0 }
    expect(estimateCostLocal({ ...v45, steps: 28, img2img }, null).totalAnlas).toBe(10)
    expect(estimateCostLocal({ ...v5, width: 64, height: 64, steps: 1, img2img }, null).totalAnlas).toBe(2)
    const large = { ...v5, width: 2048, height: 1536, steps: 50, img2img, preciseReferences: Array(16).fill(ref) }
    expect(estimateCostLocal(large, null).totalAnlas).toBe(155)
  })

  it('checks current entitlement, stale snapshots and V5-only battery availability', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2_000_000_000_000))
    expect(hasOpus(null)).toBe(false)
    expect(hasOpus(opus)).toBe(true)
    for (const fields of [
      { stale: true }, { tier: 2 }, { isOpus: false }, { expiresAt: null, active: true },
      { expiresAt: 2_000_000_000 }, { accountType: 'unknown', expiresAt: 1 },
    ]) {
      expect(estimateCostLocal(v5, { ...opus, ...fields }).totalAnlas).toBe(26)
    }
    expect(hasOpus({ ...opus, accountType: 'Admin', tier: 0, expiresAt: null })).toBe(true)
    for (const available of [null, false]) {
      const account = { ...opus, usageBattery: { ...opus.usageBattery, available } }
      expect(estimateCostLocal(v5, account).totalAnlas).toBe(26)
      expect(estimateCostLocal(v45, account).totalAnlas).toBe(0)
    }
  })

  it('checks active conditioning and enabled characters only', async () => {
    const client = createPreviewIpc(opus)
    const character = { enabled: true, prompt: '', uc: '', position: null }
    const characters = Array(7).fill(character)
    for (const fields of [
      { characters }, { vibes: Array(17).fill(vibe) }, { preciseReferences: Array(17).fill(ref) },
      { preciseReferences: [{ ...ref, fidelity: Infinity }] }, { vibes: [{ ...vibe, informationExtracted: 0 }] },
    ]) await expect(client.estimateCost({ ...v45, ...fields })).rejects.toMatchObject(validation)
    const recipe = { ...v45, preciseReferences: [ref], vibes: Array(17).fill(vibe) }
    expect((await client.estimateCost(recipe)).totalAnlas).toBe(5)
    expect((await client.estimateCost({ ...v5, characters })).totalAnlas).toBe(0)
  })
})

describe('Preview Vibe quote identity', () => {
  it('preserves imported mask and model defaults without turning a legacy V4 vector into a V4.5 cache hit', async () => {
    const client = createPreviewIpc(opus)
    const payload = {
      identifier: 'novelai-vibe-transfer', version: 1, type: 'image',
      image: 'AA==', mask: 'AA==',
      encodings: {
        v4full: { [variant.paramsSha256]: { encoding: 'legacy' } },
        'v4-5curated': { [sha('information_extracted:1,mask:AA==')]: { encoding: 'current' } },
      },
    }
    const [imported] = await client.importVibeFile(btoa(JSON.stringify(payload)), 'ink.naiv4vibe')
    expect(imported).toMatchObject({ informationExtracted: 1, mask: 'AA==', encodings: [{ encoding: 'current' }] })
    expect((await client.estimateCost({ ...v45, vibes: [imported] })).totalAnlas).toBe(2)
    expect((await client.estimateCost({ ...v45, model: 'nai-diffusion-4-5-curated', vibes: [imported] })).totalAnlas).toBe(0)
  })

  it('accepts portable, canonical and legacy parameters and keeps an empty mask distinct', async () => {
    const client = createPreviewIpc(opus)
    const quote = async (mask: string | null, paramsSha256: string) => (
      await client.estimateCost({ ...v45, vibes: [{ ...vibe, mask, encodings: [{ ...variant, paramsSha256 }] }] })
    ).totalAnlas
    const key = (mask: string) => sha('information_extracted:0.7,mask:' + mask)
    const wrapped = 'A\nA=='
    expect(await quote(null, variant.paramsSha256)).toBe(0)
    expect(await quote('', variant.paramsSha256)).toBe(2)
    expect(await quote('', key(''))).toBe(0)
    expect(await quote('', key(sha('')))).toBe(0)
    for (const params of [key(wrapped), key(sha('AA==')), key(sha(wrapped))]) {
      expect(await quote(wrapped, params)).toBe(0)
    }
    expect(await quote(wrapped, key('AA=='))).toBe(2)
    expect(await quote('data:image/png;base64,AA==', key(sha('AA==')))).toBe(0)
    expect(await quote(null, 'a'.repeat(64))).toBe(2)
    const largeMask = 'ABCD'.repeat(5000)
    expect(await quote(largeMask, key(sha(largeMask)))).toBe(0)
  })

  it('requires the right model and a usable vector when no source exists', async () => {
    const client = createPreviewIpc(opus)
    const vectorOnly = { ...vibe, imageBase64: null, encodings: [{ ...variant, paramsSha256: 'unknown' }] }
    expect((await client.estimateCost({ ...v45, vibes: [vectorOnly] })).totalAnlas).toBe(0)
    for (const item of [
      { ...vibe, imageBase64: 'invalid!' },
      { ...vectorOnly, encodings: [] },
      { ...vectorOnly, encodings: [{ ...variant, encoding: 'bad\0vector' }] },
      { ...vectorOnly, encodings: [{ ...variant, model: 'nai-diffusion-4-5-curated' as const }] },
    ]) await expect(client.estimateCost({ ...v45, vibes: [item] })).rejects.toMatchObject(validation)
    const wrongInfo = { ...vibe, informationExtracted: 1, encodings: [variant] }
    expect((await client.estimateCost({ ...v45, vibes: [wrongInfo] })).totalAnlas).toBe(2)
  })

  it('keeps cache identity in the display quote without exposing original vectors or prompts', () => {
    const item = { ...vibe, mask: 'AA==', encodings: [variant, { ...variant, encoding: 'bad\0vector' }] }
    const recipe = { ...v45, prompt: 'private', vibes: [item] }
    const { result } = renderHook(() => useCostRecipe(recipe))
    expect(result.current.prompt).toBe('')
    expect(result.current.vibes[0]).toMatchObject({
      imageBase64: item.imageBase64, mask: item.mask, encodings: [{ ...variant, encoding: '1' }],
    })
    expect(estimateCostLocal(result.current, opus).totalAnlas).toBe(2)
    expect(estimateCostLocal(recipe, opus).totalAnlas).toBe(2)
  })

  it('budgets excess slots per sample, but new encodings just once across a batch', async () => {
    const client = createPreviewIpc(opus)
    await client.pauseQueue()
    const cached = { ...vibe, encodings: [variant] }
    const recipe = { ...v45, steps: 28, nSamples: 2, vibes: Array(5).fill(cached) }
    expect((await client.estimateCost(recipe)).totalAnlas).toBe(44)
    const stale = { ...vibe, encodings: [{ ...variant, paramsSha256: 'a'.repeat(64) }] }
    expect((await client.estimateCost({ ...recipe, vibes: Array(5).fill(stale) })).totalAnlas).toBe(46)
    expect((await client.estimateCost({ ...recipe, nSamples: 1 }, 2)).totalAnlas).toBe(4)
    const missing = [vibe, { ...vibe, id: 'same', strength: 0.9 }, { ...vibe, mask: '' },
      { ...vibe, imageBase64: 'AQ==' }, { ...vibe, informationExtracted: 1 }]
    const batch = { ...recipe, nSamples: 1, vibes: missing }
    const quote = await client.estimateCost(batch, 3)
    expect(quote.totalAnlas).toBe(14)
    const jobs = await client.enqueueGeneration(batch, 3, quote.allowPaidSpendToken)
    expect(jobs.map((job) => job.estimatedAnlas)).toEqual([10, 2, 2])
  })
})

it('searches preview archives by indexed text or exact integer seed, combined with filters', async () => {
  vi.useFakeTimers()
  const client = createPreviewIpc(opus)
  await client.upsertWildcard({ id: '', name: 'sky', entries: ['dawn'] })
  await client.upsertWildcard({ id: '', name: 'avoid', entries: ['glare'] })
  const recipe = {
    ...v5, prompt: '__sky__', negativePrompt: '__avoid__', seed: 9123456789,
    characters: [{ enabled: true, prompt: '{1.2::Ink::}', uc: '', position: null }],
  }
  await client.enqueueGeneration(recipe, 1)
  await vi.runAllTimersAsync()
  const [image] = await client.listArchivedImages()
  for (const searchQuery of [
    ' /preview/ARCHIVE/ ', 'DIFFUSION-5-FULL', '657484a5', '__sky__', 'DAWN',
    '__avoid__', 'Glare', 'ink', ' 9123456789 ', '+09123456789',
  ]) {
    expect(await client.listArchivedImages({ searchQuery }), searchQuery).toEqual([image])
  }
  for (const searchQuery of ['91234567', '9123456789.0', '9123456789e0']) {
    expect(await client.listArchivedImages({ searchQuery }), searchQuery).toEqual([])
  }
  expect(await client.listArchivedImages({ searchQuery: 'ink', starredOnly: true })).toEqual([])
  expect(await client.listArchivedImages({ searchQuery: 'glare', model: v45.model })).toEqual([])
  expect(await client.listArchivedImages({ searchQuery: 'glare', tag: '[1.2::INK::]' })).toEqual([image])
})

describe('Preview batch and XY approval', () => {
  it('rejects invalid counts before creating a partial queue', async () => {
    const client = createPreviewIpc()
    await client.pauseQueue()
    for (const count of [0, 2.5, 101]) {
      await expect(client.estimateCost(v5, count)).rejects.toMatchObject(validation)
      await expect(client.enqueueGeneration(v5, count)).rejects.toMatchObject(validation)
    }
    expect(await client.listQueue()).toEqual([])
    expect((await client.estimateCost(v5, 100)).totalAnlas).toBe(2600)
  })

  it('binds consent to the full ordered recipes and session even when totals agree', async () => {
    const client = createPreviewIpc()
    await client.pauseQueue()
    const recipe = { ...v5, prompt: '私有提示', img2img: { imageBase64: 'x'.repeat(2048), strength: 0.9, noise: 0 } }
    const { allowPaidSpendToken: token } = await client.estimateCost(recipe)
    expect(token).toMatch(/^preview-confirm-[0-9a-f]{64}$/)
    expect((await client.estimateCost(structuredClone(recipe))).allowPaidSpendToken).toBe(token)
    const other = { ...recipe, prompt: 'same price' }
    await expect(client.enqueueGeneration(other, 1, token)).rejects.toMatchObject(guardrail)
    const diffImage = { ...recipe, img2img: { ...recipe.img2img, imageBase64: 'x'.repeat(2047) + 'y' } }
    await expect(client.enqueueGeneration(diffImage, 1, token)).rejects.toMatchObject(guardrail)
    expect(estimateCostLocal([recipe, other], null).allowPaidSpendToken)
      .not.toBe(estimateCostLocal([other, recipe], null).allowPaidSpendToken)
    await client.clearApiToken()
    await expect(client.enqueueGeneration(recipe, 1, token)).rejects.toMatchObject(guardrail)
    expect(await client.listQueue()).toEqual([])
    const fresh = await client.estimateCost(recipe)
    expect(await client.enqueueGeneration(recipe, 1, fresh.allowPaidSpendToken)).toHaveLength(1)
  })

  it('quotes one sample per cell in row order and binds the authored seed before locking a random draw', async () => {
    const client = createPreviewIpc(opus)
    await client.pauseQueue()
    const spec: XySweepSpec = {
      recipe: { ...v5, nSamples: 4 },
      x: { parameter: 'effort', values: ['medium', 'high'] },
      y: { parameter: 'steps', values: ['28', '29'] },
    }
    const quote = await client.estimateXyCost(spec)
    expect(quote.totalAnlas).toBe(30)
    const reversed = { ...spec, x: { ...spec.x, values: ['high', 'medium'] } }
    await expect(client.enqueueXySweep(reversed, quote.allowPaidSpendToken)).rejects.toMatchObject(guardrail)
    const seeded = { ...spec, recipe: { ...spec.recipe, seed: 42424242 } }
    await expect(client.enqueueXySweep(seeded, quote.allowPaidSpendToken)).rejects.toMatchObject(guardrail)
    const jobs = await client.enqueueXySweep(spec, quote.allowPaidSpendToken)
    expect(jobs.map((job) => job.estimatedAnlas)).toEqual([0, 0, 0, 30])
    const seeds = jobs.map((job) => 'recipe' in job && job.recipe.seed)
    expect(seeds[0]).toEqual(expect.any(Number))
    expect(new Set(seeds).size).toBe(1)
    expect(spec.recipe.seed).toBeNull()
  })

  it('quotes Vibe strength sweeps using one shared encoding regardless of strength', async () => {
    const client = createPreviewIpc(opus)
    await client.pauseQueue()
    const spec: XySweepSpec = {
      recipe: { ...v45, vibes: [vibe] },
      x: { parameter: 'vibeStrength', values: ['0.1', '1.2'] },
      y: { parameter: 'sampler', values: ['Euler-a', 'DPM++ 2M SDE'] },
    }
    const quote = await client.estimateXyCost(spec)
    expect(quote.totalAnlas).toBe(2)
    expect(expandXyRecipesLocal(spec, [])[2].sampler).toBe('k_dpmpp_2m_sde')
    const jobs = await client.enqueueXySweep(spec, quote.allowPaidSpendToken)
    expect(jobs.map((job) => job.estimatedAnlas)).toEqual([2, 0, 0, 0])
  })

  it('rejects invalid axes and an over-limit cell during both estimation and submission', async () => {
    const client = createPreviewIpc()
    await client.pauseQueue()
    const axes: XyAxis[] = [
      { parameter: 'steps', values: ['23', '23.5'] }, { parameter: 'steps', values: ['1e1'] },
      { parameter: 'steps', values: parseXyValues('steps', '21-22:0.5') },
      { parameter: 'sampler', values: ['unknown'] }, { parameter: 'scale', values: ['0xff'] },
      { parameter: 'effort', values: ['high'] }, { parameter: 'vibeStrength', values: ['0.4'] },
      { parameter: 'referenceStrength', values: ['0.6'] }, { parameter: 'scale', values: Array(41).fill('1') },
    ]
    const overLimit: XySweepSpec = {
      recipe: { ...v5, width: 2048, height: 1536 }, x: { parameter: 'steps', values: ['23', '50'] }, y: null,
    }
    for (const spec of [overLimit, ...axes.map((x) => ({ recipe: v45, x, y: null }))]) {
      await expect(client.estimateXyCost(spec)).rejects.toMatchObject(validation)
      await expect(client.enqueueXySweep(spec)).rejects.toMatchObject(validation)
    }
    expect(await client.listQueue()).toEqual([])
  })
})

describe('Preview worker sample archives', () => {
  it('archives every sample under its one queue row, in response order, using one draw per request', async () => {
    vi.useFakeTimers()
    const client = createPreviewIpc()
    const recipe = { ...v5, prompt: '||ink|snow||', width: 831, height: 1234, nSamples: 3, seed: 0 }
    const quote = await client.estimateCost(recipe, 2)
    const indexed: string[] = []
    await client.listen('ArchiveIndexed', (id) => indexed.push(id))
    await client.enqueueGeneration(recipe, 2, quote.allowPaidSpendToken)
    await vi.runAllTimersAsync()

    const queue = await client.listQueue()
    const images = await client.listArchivedImages()
    expect(queue).toHaveLength(2)
    expect(queue.map((row) => row.estimatedAnlas)).toEqual([78, 78])
    expect(queue.every((row) => row.status === 'Completed' && row.archivedImageIds.length === 3)).toBe(true)
    expect(indexed).toEqual(queue.flatMap((row) => row.archivedImageIds))
    expect(new Set(indexed).size).toBe(6)
    expect(new Set(images.map((img) => img.path)).size).toBe(6)
    expect(images.map((img) => img.id)).toEqual([...indexed].reverse())
    for (const row of queue) {
      for (const id of row.archivedImageIds) {
        const image = images.find((img) => img.id === id)
        expect(image).toMatchObject({ width: 832, height: 1216, seed: 0, model: v5.model, recipe })
        expect(image?.resolved).toEqual('resolved' in row && row.resolved)
        expect(await client.readArchivedImageDataUrl(id)).toMatch(/^data:image\/png;base64,/)
      }
    }
  })

  it('shares the resolved 32-bit seed across eight samples without replacing the authored null seed', async () => {
    vi.useFakeTimers()
    const client = createPreviewIpc()
    const recipe = { ...v45, width: 512, height: 704, nSamples: 8 }
    const quote = await client.estimateCost(recipe)
    await client.enqueueGeneration(recipe, 1, quote.allowPaidSpendToken)
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    await vi.runAllTimersAsync()
    const [row] = await client.listQueue()
    const images = await client.listArchivedImages()
    expect(new Set(row.archivedImageIds).size).toBe(8)
    expect(images).toHaveLength(8)
    for (const image of images) {
      expect(image).toMatchObject({ seed: 2147483647, resolved: { seed: 2147483647 }, recipe: { seed: null } })
    }
  })

  it('cancels a pending batch item but settles an already sent multi-sample request exactly once', async () => {
    vi.useFakeTimers()
    const client = createPreviewIpc()
    const recipe = { ...v5, nSamples: 2 }
    const quote = await client.estimateCost(recipe, 2)
    const [first, second] = await client.enqueueGeneration(recipe, 2, quote.allowPaidSpendToken)
    await client.cancelQueueItem(second.id)
    await vi.advanceTimersToNextTimerAsync()
    const [sent, pending] = await client.cancelQueueItem(first.id)
    expect(sent.status).toBe('Running')
    expect(pending.status).toBe('Cancelled')
    await vi.runAllTimersAsync()
    const [finished, skipped] = await client.listQueue()
    expect(finished).toMatchObject({ status: 'Completed', error: null })
    expect(finished.archivedImageIds).toHaveLength(2)
    expect(skipped).toMatchObject({ status: 'Cancelled', archivedImageIds: [] })
    expect(await client.listArchivedImages()).toHaveLength(2)
    expect((await client.cancelQueueItem(first.id))[0].status).toBe('Completed')
  })

  it.each([false, true])('uses a single sample per XY cell, with an original cell cancelled=%s', async (cancel) => {
    vi.useFakeTimers()
    const client = createPreviewIpc(opus)
    const spec: XySweepSpec = {
      recipe: { ...v5, width: 831, height: 1234, nSamples: 4, seed: 9999999999 },
      x: { parameter: 'steps', values: ['21', '23'] }, y: { parameter: 'scale', values: ['4', '6'] },
    }
    const jobs = await client.enqueueXySweep(spec)
    if (cancel) await client.cancelQueueItem(jobs[1].id)
    await vi.runAllTimersAsync()
    const queue = await client.listQueue()
    const images = await client.listArchivedImages()
    expect(queue.map((row) => row.archivedImageIds.length)).toEqual([1, cancel ? 0 : 1, 1, 1])
    expect(images).toHaveLength(cancel ? 3 : 5)
    expect(images.filter((img) => img.tags.includes('xy-grid'))).toHaveLength(cancel ? 0 : 1)
    expect(images.every((img) => img.seed === spec.recipe.seed && img.recipe?.nSamples === 1)).toBe(true)
    const cells = images.filter((img) => !img.tags.includes('xy-grid'))
    expect(cells.every((img) => img.width === 832 && img.height === 1216)).toBe(true)
  })
})

describe('Preview reverse import sample count', () => {
  const metadata = (n_samples: unknown, width = 512, height = 704) =>
    btoa(JSON.stringify({ Comment: JSON.stringify({ prompt: 'rain', width, height, n_samples }) }))

  it('imports 1–8 samples and defers area limits to the quote', async () => {
    const client = createPreviewIpc(opus)
    for (const count of [undefined, null, 1, 2, 8]) {
      const { recipe } = await client.reverseImportImage(metadata(count))
      expect(recipe.nSamples).toBe(count ?? 1)
      expect((await client.estimateCost(recipe)).totalAnlas > 0).toBe((count ?? 1) > 1)
    }
    const { recipe } = await client.reverseImportImage(metadata(8, 832, 1216))
    expect(recipe.nSamples).toBe(8)
    await expect(client.estimateCost(recipe)).rejects.toMatchObject(validation)
  })

  it('rejects invalid n_samples as metadata errors instead of silently quoting a single image', async () => {
    const client = createPreviewIpc()
    for (const count of [0, -1, 9, 1.5, '2', true, [], {}]) {
      await expect(client.reverseImportImage(metadata(count))).rejects.toMatchObject({
        code: 'NoMetadata', data: 'Invalid generation settings in Comment',
      })
    }
  })
})

describe('Preview queue authorization transitions', () => {
  it('keeps unlocked XY quotes stable, but invalidates a paid quote when the discount expires', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(2_000_000_000_000)
    const client = createPreviewIpc({ ...opus, expiresAt: 2_000_000_001 })
    const spec: XySweepSpec = {
      recipe: { ...v5, preciseReferences: [ref] },
      x: { parameter: 'scale', values: ['4', '5'] }, y: null,
    }
    const original = await client.estimateXyCost(spec)
    expect(original.totalAnlas).toBe(10)
    expect(await client.estimateXyCost(spec)).toEqual(original)
    vi.setSystemTime(2_000_000_001_000)
    const updated = await client.estimateXyCost(spec)
    expect(updated.totalAnlas).toBe(62)
    await expect(client.enqueueXySweep(spec, original.allowPaidSpendToken)).rejects.toMatchObject({
      ...guardrail, data: updated,
    })
    expect(await client.listQueue()).toEqual([])
    const jobs = await client.enqueueXySweep(spec, updated.allowPaidSpendToken)
    await vi.runAllTimersAsync()
    const seeds = (await client.listArchivedImages()).map((image) => image.seed)
    expect(seeds).toHaveLength(3)
    expect(seeds).toEqual(Array(3).fill('recipe' in jobs[0] && jobs[0].recipe.seed))
  })

  it('rejects duplicate retries and removal of an in-flight request until it settles', async () => {
    vi.useFakeTimers()
    const client = createPreviewIpc(opus)
    const [job] = await client.enqueueGeneration(v5, 1)
    await expect(client.retryQueueItem(job.id)).rejects.toMatchObject(validation)
    await vi.advanceTimersToNextTimerAsync()
    await client.cancelQueueItem(job.id)
    await expect(client.retryQueueItem(job.id)).rejects.toMatchObject(validation)
    await expect(client.removeQueueItem(job.id)).rejects.toMatchObject(validation)
    await vi.runAllTimersAsync()
    await expect(client.retryQueueItem(job.id)).rejects.toMatchObject(validation)
    expect((await client.listQueue())[0].status).toBe('Completed')
    expect(await client.listArchivedImages()).toHaveLength(1)
    expect(await client.removeQueueItem(job.id)).toEqual([])
  })

  it('only retries a cancelled job on explicit approval at its current price', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(2_000_000_000_000)
    const client = createPreviewIpc({ ...opus, expiresAt: 2_000_000_001 })
    const recipe = { ...v5, preciseReferences: [ref] }
    const original = await client.estimateCost(recipe)
    const [job] = await client.enqueueGeneration(recipe, 1, original.allowPaidSpendToken)
    await client.cancelQueueItem(job.id)
    vi.setSystemTime(2_000_000_001_000)
    const fresh = await client.estimateCost(recipe)
    await expect(client.retryQueueItem(job.id, original.allowPaidSpendToken)).rejects.toMatchObject({
      ...guardrail, data: fresh,
    })
    expect((await client.listQueue())[0].status).toBe('Cancelled')
    await client.retryQueueItem(job.id, fresh.allowPaidSpendToken)
    await vi.runAllTimersAsync()
    expect((await client.listQueue())[0]).toMatchObject({ status: 'Completed', estimatedAnlas: 31 })
    expect(await client.listArchivedImages()).toHaveLength(1)
  })

  it('pauses unsent items when Opus expires between jobs and requires an updated quote on resume', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(2_000_000_000_000)
    const client = createPreviewIpc({ ...opus, expiresAt: 2_000_000_001 })
    const recipe = { ...v5, preciseReferences: [ref] }
    const original = await client.estimateCost(recipe, 3)
    await client.enqueueGeneration(recipe, 3, original.allowPaidSpendToken)
    await vi.advanceTimersToNextTimerAsync()
    vi.setSystemTime(2_000_000_001_000)
    await vi.runAllTimersAsync()
    expect((await client.listQueue()).map((row) => row.status)).toEqual(['Completed', 'Paused', 'Paused'])
    expect(await client.listArchivedImages()).toHaveLength(1)
    const fresh = await client.estimateCost(recipe, 2)
    await expect(client.resumeQueue(original.allowPaidSpendToken)).rejects.toMatchObject({ ...guardrail, data: fresh })
    await client.resumeQueue(fresh.allowPaidSpendToken)
    await vi.runAllTimersAsync()
    expect((await client.listQueue()).map((row) => row.estimatedAnlas)).toEqual([5, 31, 31])
    expect(await client.listArchivedImages()).toHaveLength(3)
  })

  it('keeps the quoted discount when the clock crosses expiry during authorization', async () => {
    vi.useFakeTimers()
    const expiry = 2_000_000_001_000
    vi.setSystemTime(expiry - 1)
    const client = createPreviewIpc({ ...opus, expiresAt: expiry / 1000 })
    const recipe = { ...v5, preciseReferences: [ref] }
    const quote = await client.estimateCost(recipe)
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(expiry - 1).mockReturnValue(expiry)
    await client.enqueueGeneration(recipe, 1, quote.allowPaidSpendToken)
    clock.mockRestore()
    vi.setSystemTime(expiry)
    await vi.runAllTimersAsync()
    expect((await client.listQueue())[0]).toMatchObject({ status: 'Paused', estimatedAnlas: 5 })
    expect(await client.listArchivedImages()).toEqual([])
  })

  it('does not transfer already queued paid work to a different preview credential scope', async () => {
    vi.useFakeTimers()
    const client = createPreviewIpc()
    const quote = await client.estimateCost(v5, 2)
    await client.enqueueGeneration(v5, 2, quote.allowPaidSpendToken)
    await client.clearApiToken()
    await vi.runAllTimersAsync()
    expect((await client.listQueue()).map((row) => row.status)).toEqual(['Paused', 'Paused'])
    await expect(client.resumeQueue(quote.allowPaidSpendToken)).rejects.toMatchObject(guardrail)
    expect(await client.listArchivedImages()).toEqual([])
  })
})
