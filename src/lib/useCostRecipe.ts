import { useMemo } from 'react'
import type { GenerationRecipe } from '../types/domain'
import { usableEncoding } from './previewPricing'
import { createDefaultRecipe, isV5Model } from './recipe'

export const PRICE_DEBOUNCE_MS = 150

/** Display only. Approval and enqueue must always use the full authored recipe. */
export function useCostRecipe(recipe: GenerationRecipe): GenerationRecipe {
  const {
    model, effort, width, height, steps, sampler, noiseSchedule, scale, cfgRescale,
    seed, nSamples, preciseReferences, vibes,
  } = recipe
  const strength = recipe.img2img?.strength
  const noise = recipe.img2img?.noise
  const characters = recipe.characters.filter((c) => c.enabled).length
  return useMemo(() => {
    const refs = preciseReferences.filter((r) => r.enabled).map((r) => ({ ...r, imageBase64: '' }))
    // Only active V4.5 sources and masks must cross IPC: cache identity is
    // verified from actual bytes by Rust. IDs alone are not trustworthy.
    const active = isV5Model(model) || refs.length ? [] : vibes.filter((v) => v.enabled)
    return {
      ...createDefaultRecipe(model),
      effort, width, height, steps, sampler, noiseSchedule, scale, cfgRescale, seed, nSamples,
      characters: Array.from({ length: characters }, () => ({ enabled: true, prompt: '', uc: '', position: null })),
      img2img: strength == null || noise == null ? null : { strength, noise, imageBase64: '' },
      preciseReferences: refs,
      vibes: active.map((v) => ({
        ...v, name: '', thumbnail: null,
        encodings: v.encodings.filter((e) => usableEncoding(e, model))
          .map((e) => ({ ...e, encoding: '1' })),
      })),
    }
  }, [model, effort, width, height, steps, sampler, noiseSchedule, scale, cfgRescale,
    seed, nSamples, characters, strength, noise, preciseReferences, vibes])
}
