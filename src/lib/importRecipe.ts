import type { StudioIpc } from './ipc'
import type { GenerationRecipe, StudioError } from '../types/domain'

export const VIBE_FILES = '.json,.png,.naiv4vibe,.naiv4vibebundle,.naiv4vibe.png,.naiv4vibebundle.png,image/png,application/json'
export const ALL_FIELDS = { prompts: true, characters: true, settings: true, seed: true, vibes: true }
export type ReverseImportSelection = typeof ALL_FIELDS

export async function readImport(client: StudioIpc, bytes: string, name: string, vibeOnly: boolean) {
  // Plain PNGs may contain both generation settings and naidata. Prefer settings
  // except in the dedicated Vibe picker, or when the file explicitly says Vibe.
  if (!vibeOnly && !/\.(?:json|naiv4vibe(?:bundle)?(?:\.png)?)$/i.test(name)) {
    try {
      return await client.reverseImportImage(bytes)
    } catch (err) {
      if ((err as StudioError)?.code !== 'NoMetadata' || !/\.png$/i.test(name)) throw err
    }
  }
  // This endpoint accepts documents/cards only, never creates a new image source.
  return { vibes: await client.importVibeFile(bytes, name) }
}

export function applyImport(before: GenerationRecipe, imported: GenerationRecipe, selected: ReverseImportSelection) {
  return {
    ...(selected.settings ? imported : before),
    prompt: selected.prompts ? imported.prompt : before.prompt,
    negativePrompt: selected.prompts ? imported.negativePrompt : before.negativePrompt,
    characters: selected.characters ? imported.characters : before.characters,
    useCoords: selected.characters ? imported.useCoords : before.useCoords,
    seed: selected.seed ? imported.seed : before.seed,
    vibes: selected.vibes ? imported.vibes : before.vibes,
    normalizeReferenceStrengthMultiple: selected.vibes
      ? imported.normalizeReferenceStrengthMultiple : before.normalizeReferenceStrengthMultiple,
    // Metadata never authorizes importing private local assets, snippet links or a base image.
    preciseReferences: before.preciseReferences,
    snippetIds: before.snippetIds,
    img2img: selected.settings ? null : before.img2img,
  }
}
