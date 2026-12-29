import type { StudioIpc } from './ipc'
import type { GenerationRecipe, StudioError } from '../types/domain'

export const VIBE_FILES = '.json,.png,.naiv4vibe,.naiv4vibebundle,.naiv4vibe.png,.naiv4vibebundle.png,image/png,application/json'
export const ALL_FIELDS = { prompts: true, characters: true, settings: true, seed: true, vibes: true }
export type ReverseImportSelection = typeof ALL_FIELDS

export function isVibeFile(name: string) {
  return /\.(?:json|naiv4vibe(?:bundle)?(?:\.png)?)$/i.test(name)
}

export async function readImport(client: StudioIpc, bytes: string, name: string, vibeOnly: boolean) {
  // Plain PNGs may contain both generation settings and naidata. Prefer settings
  // except in the dedicated Vibe picker, or when the file explicitly says Vibe.
  if (!vibeOnly && !isVibeFile(name)) {
    try {
      return await client.reverseImportImage(bytes)
    } catch (err) {
      if ((err as StudioError)?.code !== 'NoMetadata' || !/\.png$/i.test(name)) throw err
    }
  }
  // This endpoint accepts documents/cards only, never creates a new image source.
  return { vibes: await client.importVibeFile(bytes, name) }
}

/** Unspecified groups keep live edits. A toggle restores only its own group from the two snapshots. */
export function applyImport(
  before: GenerationRecipe,
  imported: GenerationRecipe,
  selected: Partial<ReverseImportSelection>,
  current: GenerationRecipe = before,
): GenerationRecipe {
  function source(field: keyof ReverseImportSelection) {
    if (selected[field] === undefined) return current
    return selected[field] ? imported : before
  }
  const settings = source('settings')
  const { prompt, negativePrompt, promptGroup } = source('prompts')
  const { characters, useCoords } = source('characters')
  const { vibes, normalizeReferenceStrengthMultiple } = source('vibes')
  return {
    ...settings,
    prompt, negativePrompt, promptGroup, characters, useCoords,
    seed: source('seed').seed,
    vibes, normalizeReferenceStrengthMultiple,
    // Metadata never authorizes importing private local assets, snippet links or a base image.
    preciseReferences: current.preciseReferences,
    snippetIds: current.snippetIds,
    img2img: selected.settings ? null : settings.img2img,
  }
}
