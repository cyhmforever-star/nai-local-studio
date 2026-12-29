import { Channel, invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import type {
  AccountState,
  AppUpdate,
  ArchiveDetails,
  ArchiveEntry,
  ArchivedImage,
  BootstrapState,
  CharacterCard,
  CharacterPrompt,
  CostEstimate,
  EffortMode,
  GenerationRecipe,
  ModelId,
  QueueItem,
  QueueRow,
  ResolvedPrompt,
  ReverseImportResult,
  Snippet,
  StudioError,
  StudioEvents,
  StudioSettings,
  TagSuggestion,
  TagWeightAdjustment,
  TextPreset,
  TokenStatus,
  UpdateProgress,
  VibeItem,
  Wildcard,
  XySweepSpec,
} from '../types/domain'
import { validPreset, withoutCardSource, withSavedItem } from './library'
import { bindPreviewToken } from './previewPricing'
import { createPreviewArtwork } from './previewArtwork'
import { createPreviewRetouch } from './previewRetouch'
import type { RetouchIpc } from '../types/retouch'
import {
  adjustTagWeightPure,
  appendPrompt,
  computeEffectiveState,
  createDefaultRecipe,
  expandXyRecipesLocal,
  hasOpus,
  isV5Model,
  nearestGrid64,
  priceBatchLocal,
} from './recipe'

export interface ArchiveQueryParams {
  searchQuery?: string | null
  tag?: string | null
  model?: ModelId | null
  starredOnly?: boolean
  limit?: number
  offset?: number
}

export interface StudioIpc {
  readonly preview: boolean
  readonly retouch: RetouchIpc
  checkForUpdate(): Promise<AppUpdate | null>
  installUpdate(version: string, onProgress: (progress: UpdateProgress) => void): Promise<void>
  getBootstrapState(): Promise<BootstrapState>
  saveApiToken(token: string): Promise<TokenStatus>
  clearApiToken(): Promise<TokenStatus>
  refreshAccountState(): Promise<AccountState>
  updateSettings(settings: StudioSettings): Promise<StudioSettings>
  chooseArchiveDirectory(): Promise<string | null>
  estimateCost(recipe: GenerationRecipe, count?: number): Promise<CostEstimate>
  estimateXyCost(spec: XySweepSpec): Promise<CostEstimate>
  enqueueGeneration(
    recipe: GenerationRecipe,
    count: number,
    allowPaidSpendToken?: string | null,
  ): Promise<QueueRow[]>
  enqueueXySweep(
    spec: XySweepSpec,
    allowPaidSpendToken?: string | null,
  ): Promise<QueueRow[]>
  listQueue(): Promise<QueueRow[]>
  pauseQueue(): Promise<QueueRow[]>
  resumeQueue(allowPaidSpendToken?: string | null): Promise<QueueRow[]>
  cancelQueueItem(id: string): Promise<QueueRow[]>
  retryQueueItem(id: string, allowPaidSpendToken?: string | null): Promise<QueueRow[]>
  removeQueueItem(id: string): Promise<QueueRow[]>
  clearFinishedQueue(): Promise<QueueRow[]>
  prepareVibeFromImage(
    imageBase64: string,
    name: string,
    informationExtracted: number,
    strength: number,
  ): Promise<VibeItem>
  importVibeFile(bytesBase64: string, fileName: string): Promise<VibeItem[]>
  exportVibeBundle(vibes: VibeItem[], asBundle: boolean, includeSources?: boolean): Promise<string>
  saveVibeBundle(vibes: VibeItem[], includeSources?: boolean): Promise<boolean>
  saveArchivedVibePng(id: string): Promise<boolean>
  reverseImportImage(bytesBase64: string): Promise<ReverseImportResult>
  listArchivedImages(params?: ArchiveQueryParams): Promise<ArchiveEntry[]>
  readArchiveThumbnail(id: string): Promise<string>
  getArchiveDetails(id: string): Promise<ArchiveDetails>
  getArchivedRecipe(id: string): Promise<GenerationRecipe>
  readArchivedImageDataUrl(id: string): Promise<string>
  toggleArchivedStar(id: string, starred: boolean): Promise<ArchiveEntry>
  deleteArchivedImage(id: string, deleteFile: boolean): Promise<void>
  reindexArchive(): Promise<number>
  listSnippets(): Promise<Snippet[]>
  upsertSnippet(snippet: Snippet): Promise<Snippet>
  deleteSnippet(id: string): Promise<void>
  listTextPresets(): Promise<TextPreset[]>
  upsertTextPreset(preset: TextPreset): Promise<TextPreset>
  deleteTextPreset(id: string): Promise<void>
  listCharacterCards(): Promise<CharacterCard[]>
  upsertCharacterCard(card: CharacterCard): Promise<CharacterCard>
  deleteCharacterCard(id: string): Promise<void>
  listWildcards(): Promise<Wildcard[]>
  upsertWildcard(wildcard: Wildcard): Promise<Wildcard>
  deleteWildcard(id: string): Promise<void>
  suggestTags(
    query: string,
    model: ModelId,
    furryMode: boolean,
    online: boolean,
  ): Promise<TagSuggestion[]>
  adjustTagWeight(
    prompt: string,
    selectionStart: number,
    selectionEnd: number,
    delta: number,
  ): Promise<TagWeightAdjustment>
  listen<K extends keyof StudioEvents>(
    event: K,
    handler: (payload: StudioEvents[K]) => void,
  ): Promise<UnlistenFn>
}

const desktop: StudioIpc = {
  preview: false,
  retouch: {
    ask: (request) => invoke('ask_assistant', { request }),
    cancel: (sessionId, requestId) => invoke('cancel_assistant', { sessionId, requestId }),
    estimate: (draft, usePaid = false) => invoke(
      'estimate_retouch_cost', usePaid ? { draft, usePaid } : { draft },
    ),
    enqueue: (draft, allowPaidSpendToken = null, usePaid = false) => invoke(
      'enqueue_retouch', usePaid ? { draft, allowPaidSpendToken, usePaid } : { draft, allowPaidSpendToken },
    ),
    history: (rootId = null, limit = 50, offset = 0) => invoke('retouch_history', { rootId, limit, offset }),
    source: (id) => invoke('retouch_source', { id }),
    version: (id) => invoke('retouch_version', { id }),
    setGallery: (ids, inGallery) => invoke('set_retouch_gallery', { ids, inGallery }),
    deleteVersions: (ids) => invoke('delete_retouch_versions', { ids }),
  },
  checkForUpdate: () => invoke('check_for_update'),
  installUpdate: (version, onProgress) => invoke('install_update', {
    version,
    onProgress: new Channel<UpdateProgress>(onProgress),
  }),
  getBootstrapState: () => invoke('get_bootstrap_state'),
  saveApiToken: (token) => invoke('save_api_token', { token }),
  clearApiToken: () => invoke('clear_api_token'),
  refreshAccountState: () => invoke('refresh_account_state'),
  updateSettings: (settings) => invoke('update_settings', { settings }),
  chooseArchiveDirectory: () => open({
    directory: true,
    multiple: false,
    title: '选择 PNG 归档目录',
  }),
  estimateCost: (recipe, count = 1) => invoke('estimate_cost', { recipe, count }),
  estimateXyCost: (spec) => invoke('estimate_xy_cost', { spec }),
  enqueueGeneration: (recipe, count, allowPaidSpendToken = null) => invoke('enqueue_generation', {
    recipe,
    count,
    allowPaidSpendToken,
  }),
  enqueueXySweep: (spec, allowPaidSpendToken = null) => invoke('enqueue_xy_sweep', {
    spec,
    allowPaidSpendToken,
  }),
  listQueue: () => invoke('list_queue'),
  pauseQueue: () => invoke('pause_queue'),
  resumeQueue: (allowPaidSpendToken = null) => invoke('resume_queue', { allowPaidSpendToken }),
  cancelQueueItem: (id) => invoke('cancel_queue_item', { id }),
  retryQueueItem: (id, allowPaidSpendToken = null) => invoke('retry_queue_item', {
    id,
    allowPaidSpendToken,
  }),
  removeQueueItem: (id) => invoke('remove_queue_item', { id }),
  clearFinishedQueue: () => invoke('clear_finished_queue'),
  prepareVibeFromImage: (imageBase64, name, informationExtracted, strength) => invoke(
    'prepare_vibe_from_image',
    { imageBase64, name, informationExtracted, strength },
  ),
  importVibeFile: (bytesBase64, fileName) => invoke('import_vibe_file', { bytesBase64, fileName }),
  exportVibeBundle: (vibes, asBundle) => invoke('export_vibe_bundle', { vibes, asBundle }),
  saveVibeBundle: (vibes, includeSources = false) => invoke('save_vibe_bundle', { vibes, includeSources }),
  saveArchivedVibePng: (id) => invoke('save_archived_vibe_png', { id }),
  reverseImportImage: (bytesBase64) => invoke('reverse_import_image', { bytesBase64 }),
  listArchivedImages: (params = {}) => invoke('list_archived_images', {
    searchQuery: params.searchQuery ?? null,
    tag: params.tag ?? null,
    model: params.model ?? null,
    starredOnly: params.starredOnly ?? false,
    limit: params.limit ?? 50,
    offset: params.offset ?? 0,
  }),
  readArchiveThumbnail: (id) => invoke('read_archive_thumbnail', { id }),
  getArchiveDetails: (id) => invoke('get_archive_details', { id }),
  getArchivedRecipe: (id) => invoke('get_archived_recipe', { id }),
  readArchivedImageDataUrl: (id) => invoke('read_archived_image_data_url', { id }),
  toggleArchivedStar: (id, starred) => invoke('toggle_archived_star', { id, starred }),
  deleteArchivedImage: (id, deleteFile) => invoke('delete_archived_image', { id, deleteFile }),
  reindexArchive: () => invoke('reindex_archive'),
  listSnippets: () => invoke('list_snippets'),
  upsertSnippet: (snippet) => invoke('upsert_snippet', { snippet }),
  deleteSnippet: (id) => invoke('delete_snippet', { id }),
  listTextPresets: () => invoke('list_text_presets'),
  upsertTextPreset: (preset) => invoke('upsert_text_preset', { preset }),
  deleteTextPreset: (id) => invoke('delete_text_preset', { id }),
  listCharacterCards: () => invoke('list_character_cards'),
  upsertCharacterCard: (card) => invoke('upsert_character_card', { card }),
  deleteCharacterCard: (id) => invoke('delete_character_card', { id }),
  listWildcards: () => invoke('list_wildcards'),
  upsertWildcard: (wildcard) => invoke('upsert_wildcard', { wildcard }),
  deleteWildcard: (id) => invoke('delete_wildcard', { id }),
  suggestTags: (query, model, furryMode, online) => invoke('suggest_tags', {
    query,
    model,
    furryMode,
    online,
  }),
  adjustTagWeight: (prompt, selectionStart, selectionEnd, delta) => invoke('adjust_tag_weight', {
    prompt,
    selectionStart,
    selectionEnd,
    delta,
  }),
  listen: (event, handler) => listen<StudioEvents[typeof event]>(
    event,
    ({ payload }) => handler(payload),
  ),
}

// Canonical underscore Danbooru tags matching src-tauri/src/data/tags.rs
const PREVIEW_TAGS: TagSuggestion[] = [
  { tag: '1girl', aliases: ['一名女孩', '女孩', '少女', '单女'], count: 8_832_318, confidence: 1 },
  { tag: 'solo', aliases: ['单人', '独自'], count: 7_402_996, confidence: 1 },
  { tag: 'long_hair', aliases: ['长发'], count: 5_120_400, confidence: 1 },
  { tag: 'looking_at_viewer', aliases: ['看向观众', '直视镜头'], count: 4_820_100, confidence: 1 },
  { tag: 'smile', aliases: ['微笑', '笑容'], count: 4_210_900, confidence: 1 },
  { tag: 'short_hair', aliases: ['短发'], count: 3_180_500, confidence: 1 },
  { tag: 'blue_eyes', aliases: ['蓝眼', '蓝色眼睛', '蓝瞳'], count: 2_650_000, confidence: 1 },
  { tag: '1boy', aliases: ['一名男孩', '男孩', '少年', '单男'], count: 2_255_454, confidence: 1 },
  { tag: 'red_eyes', aliases: ['红眼', '红瞳', '赤瞳'], count: 1_980_200, confidence: 1 },
  { tag: 'white_hair', aliases: ['白发', '白色头发'], count: 1_640_800, confidence: 1 },
  { tag: 'school_uniform', aliases: ['校服', '制服'], count: 1_520_000, confidence: 1 },
  { tag: 'silver_hair', aliases: ['银发', '银色头发'], count: 1_180_000, confidence: 1 },
  { tag: 'depth_of_field', aliases: ['景深', '背景虚化'], count: 940_300, confidence: 1 },
  { tag: 'backlighting', aliases: ['逆光', '背光'], count: 685_400, confidence: 1 },
  { tag: 'night_sky', aliases: ['夜空'], count: 420_000, confidence: 1 },
  { tag: 'starry_sky', aliases: ['星空', '繁星'], count: 390_000, confidence: 1 },
  { tag: 'cherry_blossoms', aliases: ['樱花'], count: 365_000, confidence: 1 },
  { tag: 'moonlight', aliases: ['月光'], count: 280_000, confidence: 1 },
]

// Minimal valid 1x1 dark ink PNG for preview & tests
export const PREVIEW_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg=='

function previewId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`
}

function decodeBase64Bytes(input: string): Uint8Array {
  const payload = input.startsWith('data:')
    ? input.split(';base64,')[1] ?? ''
    : input
  const clean = payload.replace(/\s+/g, '')
  if (!clean) throw { code: 'Validation', data: 'Invalid base64 payload' } satisfies StudioError
  try {
    const binary = atob(clean)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i)
    }
    return out
  } catch {
    throw { code: 'Validation', data: 'Invalid base64 payload' } satisfies StudioError
  }
}

function extractPngTextChunks(bytes: Uint8Array): { chunks: Record<string, string>; kind: string } | null {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10]
  if (bytes.length < 8 || sig.some((b, idx) => bytes[idx] !== b)) return null
  const chunks: Record<string, string> = {}
  const decoder = new TextDecoder('utf-8', { fatal: false })
  let offset = 8
  while (offset + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 4)
    const length = view.getUint32(0, false)
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    )
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd > bytes.length) break
    const chunkData = bytes.subarray(dataStart, dataEnd)
    if (type === 'tEXt') {
      const nul = chunkData.indexOf(0)
      if (nul > 0) {
        const key = decoder.decode(chunkData.subarray(0, nul))
        const val = decoder.decode(chunkData.subarray(nul + 1))
        chunks[key] = val
      }
    } else if (type === 'iTXt') {
      const nul = chunkData.indexOf(0)
      if (nul > 0 && nul + 3 <= chunkData.length) {
        const key = decoder.decode(chunkData.subarray(0, nul))
        let cursor = nul + 3 // skip nul + compressionFlag + compressionMethod
        while (cursor < chunkData.length && chunkData[cursor] !== 0) cursor += 1
        cursor += 1
        while (cursor < chunkData.length && chunkData[cursor] !== 0) cursor += 1
        cursor += 1
        if (cursor <= chunkData.length) {
          chunks[key] = decoder.decode(chunkData.subarray(cursor))
        }
      }
    } else if (type === 'IEND') {
      break
    }
    offset = dataEnd + 4
  }
  return { chunks, kind: 'PNG Comment' }
}

function parseReverseImportPayload(bytesBase64: string): ReverseImportResult {
  const bytes = decodeBase64Bytes(bytesBase64)
  const pngParsed = extractPngTextChunks(bytes)
  const textDecoder = new TextDecoder('utf-8', { fatal: false })
  let sourceLabel = 'PNG Comment'
  let commentObj: Record<string, unknown> | null = null
  let naidataRaw: string | undefined

  if (pngParsed && pngParsed.chunks.Comment) {
    try {
      commentObj = JSON.parse(pngParsed.chunks.Comment) as Record<string, unknown>
      sourceLabel = pngParsed.chunks.Source
        ? `PNG Comment (${pngParsed.chunks.Source})`
        : 'PNG Comment'
      naidataRaw = pngParsed.chunks.naidata
    } catch {
      throw { code: 'NoMetadata', data: 'Invalid generation settings in Comment' } satisfies StudioError
    }
  } else {
    const asText = textDecoder.decode(bytes).trim()
    if (asText.startsWith('{')) {
      try {
        const raw = JSON.parse(asText) as Record<string, unknown>
        if (typeof raw.Comment === 'string') {
          commentObj = JSON.parse(raw.Comment) as Record<string, unknown>
          sourceLabel = typeof raw.__source === 'string'
            ? raw.__source
            : typeof raw.Source === 'string'
              ? `PNG Comment (${raw.Source})`
              : 'PNG Comment'
          if (typeof raw.naidata === 'string') naidataRaw = raw.naidata
        } else if ('prompt' in raw || 'v4_prompt' in raw || 'steps' in raw || 'seed' in raw) {
          commentObj = raw
          sourceLabel = typeof raw.__source === 'string' ? raw.__source : 'Alpha LSB Stealth'
        }
      } catch {
        // fallthrough to NoMetadata
      }
    }
  }

  if (!commentObj) {
    throw { code: 'NoMetadata', data: 'Missing Comment' } satisfies StudioError
  }

  const warnings: string[] = []
  const rawModel = String(commentObj.model ?? commentObj.model_name ?? '')
  let model: ModelId = 'nai-diffusion-5-full'
  if (rawModel.includes('4-5-curated') || rawModel.includes('4.5-curated')) {
    model = 'nai-diffusion-4-5-curated'
  } else if (rawModel.includes('4-5') || rawModel.includes('4.5') || Array.isArray(commentObj.reference_image_multiple)) {
    model = 'nai-diffusion-4-5-full'
  } else if (rawModel.includes('5-curated')) {
    model = 'nai-diffusion-5-curated'
  } else if (rawModel.includes('medium') || sourceLabel.includes('93F4BD30')) {
    model = 'nai-diffusion-5-full-medium'
  }

  const effort: EffortMode = model === 'nai-diffusion-5-full-medium' ? 'medium' : 'high'
  const recipe = createDefaultRecipe(model)
  recipe.effort = effort

  const v4Prompt = commentObj.v4_prompt as {
    caption?: { base_caption?: string; char_captions?: { char_caption?: string; centers?: { x: number; y: number }[] }[] }
    use_coords?: boolean
  } | undefined
  const v4Neg = commentObj.v4_negative_prompt as {
    caption?: { base_caption?: string; char_captions?: { char_caption?: string }[] }
  } | undefined

  const basePrompt = typeof v4Prompt?.caption?.base_caption === 'string'
    ? v4Prompt.caption.base_caption
    : typeof commentObj.prompt === 'string'
      ? commentObj.prompt
      : ''
  // XY metadata explicitly disables automatic presets. Matching text is authored.
  if (commentObj.tag_hint_qt === 0) {
    recipe.qualityTags = 'none'
    recipe.prompt = basePrompt
  } else {
    recipe.prompt = basePrompt
      .replace(/,\s*very aesthetic,\s*(?:masterpiece|amazing quality),\s*no text(?:,\s*-0\.8::feet::,\s*rating:general)?/gi, '')
      .trim()
  }
  if (commentObj.tag_hint_uc_preset === 0) recipe.ucPreset = 'none'
  recipe.negativePrompt = typeof v4Neg?.caption?.base_caption === 'string'
    ? v4Neg.caption.base_caption
    : typeof commentObj.uc === 'string'
      ? commentObj.uc
      : typeof commentObj.negative_prompt === 'string'
        ? commentObj.negative_prompt
        : ''

  if (typeof commentObj.width === 'number' && commentObj.width > 0) recipe.width = commentObj.width
  if (typeof commentObj.height === 'number' && commentObj.height > 0) recipe.height = commentObj.height
  if (typeof commentObj.steps === 'number' && commentObj.steps >= 1 && commentObj.steps <= 50) {
    recipe.steps = commentObj.steps
  }
  // metadata::reverse accepts 1..=8 here. Area-dependent limits are checked
  // when quoting, so the editor can show and correct an oversized request.
  const samples = commentObj.n_samples
  if (samples != null) {
    if (typeof samples !== 'number' || !Number.isInteger(samples) || samples < 1 || samples > 8) {
      throw { code: 'NoMetadata', data: 'Invalid generation settings in Comment' } satisfies StudioError
    }
    recipe.nSamples = samples
  }
  if (typeof commentObj.scale === 'number' && commentObj.scale >= 0) recipe.scale = commentObj.scale
  if (typeof commentObj.cfg_rescale === 'number') recipe.cfgRescale = commentObj.cfg_rescale
  if (typeof commentObj.sampler === 'string') recipe.sampler = commentObj.sampler
  if (typeof commentObj.noise_schedule === 'string') recipe.noiseSchedule = commentObj.noise_schedule
  if (typeof commentObj.seed === 'number') recipe.seed = commentObj.seed
  if (typeof v4Prompt?.use_coords === 'boolean') recipe.useCoords = v4Prompt.use_coords
  else if (typeof commentObj.use_coords === 'boolean') recipe.useCoords = commentObj.use_coords

  const charPrompts = Array.isArray(commentObj.characterPrompts)
    ? (commentObj.characterPrompts as {
        prompt?: string
        uc?: string
        center?: { x: number; y: number } | null
        enabled?: boolean
      }[])
    : []
  if (charPrompts.length > 0) {
    recipe.characters = charPrompts.map((c): CharacterPrompt => ({
      prompt: String(c.prompt ?? ''),
      uc: String(c.uc ?? ''),
      position: c.center && typeof c.center.x === 'number' && typeof c.center.y === 'number'
        ? { x: c.center.x, y: c.center.y }
        : null,
      enabled: c.enabled !== false,
    }))
  } else if (Array.isArray(v4Prompt?.caption?.char_captions)) {
    const negChars = v4Neg?.caption?.char_captions ?? []
    recipe.characters = v4Prompt.caption.char_captions.map((c, idx): CharacterPrompt => ({
      prompt: String(c.char_caption ?? ''),
      uc: String(negChars[idx]?.char_caption ?? ''),
      position: c.centers?.[0] ?? null,
      enabled: true,
    }))
  }

  if (naidataRaw) {
    try {
      const parsedVibes = parseVibeBytes(decodeBase64Bytes(naidataRaw), 'embedded.naiv4vibebundle', model)
      recipe.vibes = parsedVibes
    } catch {
      warnings.push('Embedded naidata Vibe chunk could not be decoded')
    }
  }

  return { recipe, source: sourceLabel, warnings }
}

// Build the portable shape from an allow-list, never by serializing VibeItem.
// A preview can reuse imported vectors, but cannot obtain a new one.
async function previewVibeFile(item: VibeItem, includeSources: boolean) {
  const image = includeSources ? item.imageBase64 || undefined : undefined
  const encodings: Record<string, Record<string, { encoding: string }>> = {}
  let first: string | undefined
  for (const { model, paramsSha256, encoding } of item.encodings) {
    if (!encoding || encoding.includes('\0') || !model.startsWith('nai-diffusion-4-5-')) continue
    const key = model.endsWith('curated') ? 'v4-5curated' : 'v4-5full'
    const variants = encodings[key] ??= Object.create(null)
    const paramKey = /^[a-f0-9]{64}$/i.test(paramsSha256) ? paramsSha256 : `variant-${Object.keys(variants).length}`
    variants[paramKey] = { encoding }
    first ??= encoding
  }
  const source = image ?? first
  if (!source) {
    throw { code: 'Validation', data: '未找到可导出的 Vibe 编码。可用「私用备份」保存原图。' } satisfies StudioError
  }
  if (!globalThis.crypto?.subtle) {
    throw { code: 'Validation', data: '浏览器导出需使用 localhost 或 HTTPS。' } satisfies StudioError
  }
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source))
  const id = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
  return {
    identifier: 'novelai-vibe-transfer', version: 1, type: image ? 'image' : 'encoding',
    image, id, encodings,
    name: includeSources ? item.name : undefined,
    thumbnail: includeSources ? item.thumbnail ?? undefined : undefined,
    importInfo: {
      information_extracted: item.informationExtracted, strength: item.strength,
      mask: includeSources ? item.mask ?? undefined : undefined,
    },
  }
}

function previewVibeModel(key: unknown): ModelId | undefined {
  // Keep the preview's v45 aliases, but never attribute V4 or unknown vectors to V4.5.
  switch (key) {
    case 'v45full': case 'v4-5full': case 'nai-diffusion-4-5-full': return 'nai-diffusion-4-5-full'
    case 'v45curated': case 'v4-5curated': case 'nai-diffusion-4-5-curated': return 'nai-diffusion-4-5-curated'
  }
}

function parseVibeBytes(bytes: Uint8Array, fileName: string, fallback: ModelId): VibeItem[] {
  const png = extractPngTextChunks(bytes)
  if (png) {
    if (!png.chunks.naidata) throw { code: 'NoMetadata', data: 'Missing naidata' } satisfies StudioError
    bytes = decodeBase64Bytes(png.chunks.naidata)
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes).trim()
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw { code: 'Validation', data: 'Invalid .naiv4vibe JSON format' } satisfies StudioError
  }
  if (!parsed || typeof parsed !== 'object' || (!Array.isArray(parsed.vibes) && !parsed.encodings && !parsed.image && !parsed.imageBase64)) {
    throw { code: 'Validation', data: 'Invalid Vibe document' } satisfies StudioError
  }
  const rawList = Array.isArray(parsed.vibes) ? parsed.vibes : [parsed]
  if (rawList.length === 0) {
    throw { code: 'Validation', data: 'Vibe bundle contains no vibes' } satisfies StudioError
  }
  const stem = fileName.replace(/\.(naiv4vibebundle|naiv4vibe|json)$/i, '').trim() || 'Imported Vibe'
  return rawList.map((entry, idx) => {
    const obj = entry as Record<string, unknown>
    const importInfo = (obj.importInfo ?? {}) as Record<string, unknown>
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id : previewId('vibe')
    const rawEncodings = obj.encodings as Record<string, Record<string, { encoding?: string }>> | undefined
    const encodings: VibeItem['encodings'] = []
    let model = previewVibeModel(importInfo.model)
    if (rawEncodings && typeof rawEncodings === 'object') {
      for (const [modelKey, variants] of Object.entries(rawEncodings)) {
        const mappedModel = previewVibeModel(modelKey)
        if (!mappedModel) continue
        model ??= mappedModel
        if (variants && typeof variants === 'object') {
          for (const [pSha, payload] of Object.entries(variants)) {
            if (typeof payload?.encoding === 'string') {
              encodings.push({
                model: mappedModel,
                paramsSha256: pSha,
                encoding: payload.encoding,
              })
            }
          }
        }
      }
    }
    const thumb = typeof obj.thumbnail === 'string' && obj.thumbnail.startsWith('data:')
      ? obj.thumbnail
      : `data:image/png;base64,${PREVIEW_PNG_BASE64}`
    return {
      id,
      name: typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim()
        : rawList.length === 1
          ? stem
          : `${stem} ${idx + 1}`,
      imageBase64: typeof obj.image === 'string' ? obj.image : null,
      thumbnail: thumb,
      informationExtracted: typeof importInfo.information_extracted === 'number'
        ? importInfo.information_extracted
        : (model ?? fallback) === 'nai-diffusion-4-5-curated' ? 1 : 0.7,
      strength: typeof importInfo.strength === 'number' ? importInfo.strength : 0.6,
      mask: typeof importInfo.mask === 'string' ? importInfo.mask : typeof obj.mask === 'string' ? obj.mask : null,
      encodings,
      enabled: true,
    }
  })
}

// Match the native library's per-field recursion and UTF-8 byte limits.
// Expand tokens by name so nested entries do not depend on creation order.
function expandPreviewWildcards(text: string, entries: Map<string, string[]>): string {
  if (!text.includes('__')) return text
  const encoder = new TextEncoder()
  let remaining = 1024 * 1024
  function expand(value: string, stack: string[]): string {
    remaining -= encoder.encode(value).length
    if (remaining < 0) {
      throw { code: 'Validation', data: '通配符展开内容过大' } satisfies StudioError
    }
    if (stack.length === 4) return value
    return value.replace(/__([^,|\r\n]+?)__/g, (token, rawName: string) => {
      const name = rawName.trim()
      const options = entries.get(name)
      if (!options?.length || stack.includes(name)) return token
      return expand(options[Math.floor(Math.random() * options.length)], [...stack, name])
    })
  }
  return expand(text, [])
}

// SQLite lower() and NOCASE only fold ASCII characters.
function sqliteLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase())
}

function cleanArchiveTag(text: string): string {
  // Strip nested weights and brackets only at the edges, as archive::clean_tag does.
  for (;;) {
    const next = text.replace(/^[\s{}[\]]+|[\s{}[\]]+$/g, '')
      .replace(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?\s*::/i, '')
      .replace(/::$/, '')
    if (next === text) return next.toLowerCase()
    text = next
  }
}

function extractPromptTags(recipe: Pick<ResolvedPrompt, 'prompt' | 'characters'>): string[] {
  const segments = [
    recipe.prompt,
    ...recipe.characters.filter((c) => c.enabled).map((c) => c.prompt),
  ]
  const seen = new Set<string>()
  for (const seg of segments) {
    for (const part of seg.split(',')) {
      const cleaned = cleanArchiveTag(part)
      if (cleaned) seen.add(cleaned)
    }
  }
  return Array.from(seen)
}

// Preview sessions keep only the presence flag. Never retain or send a token,
// and never invent a balance when there is no explicit test fixture.
export function createPreviewIpc(subscription?: AccountState): StudioIpc {
  const events = new EventTarget()
  let settings: StudioSettings = {
    archiveDir: '',
    anlasGuardrailEnabled: true,
    defaultModel: 'nai-diffusion-5-full',
    streamPreviews: true,
    requestIntervalMs: 1500,
  }
  let hasToken = false
  const newScope = () => crypto.getRandomValues(new Uint32Array(4)).join('-')
  let approvalScope = newScope()
  let account: AccountState | null = subscription ?? null
  let queue: QueueItem[] = []
  const discounted = new WeakSet<GenerationRecipe>()
  // A cell's recipe is stable across queue transitions. Keep the sheet's
  // shared base off the emitted rows and release it with the last cell.
  const sheets = new WeakMap<GenerationRecipe, {
    base: GenerationRecipe; columns: number; rows: number; remaining: number
  }>()
  let queuePaused = false
  let workerRunning = false
  let snippets: Snippet[] = []
  let presets: TextPreset[] = []
  let characterCards: CharacterCard[] = []
  let wildcards: Wildcard[] = []
  let archived: ArchivedImage[] = []
  const archivedDataUrls = new Map<string, string>()
  const artwork = createPreviewArtwork(`data:image/png;base64,${PREVIEW_PNG_BASE64}`)
  const archiveRoot = () => settings.archiveDir || '/Preview/Archive'
  const retouch = createPreviewRetouch({
    dir: archiveRoot,
    archive: () => archived,
    removeArchived(ids) {
      archived = archived.filter(image => !ids.has(image.id))
      for (const id of ids) archivedDataUrls.delete(id)
    },
    queue: () => queue,
    quote: (recipe, usePaid = false) => quotePreview([recipe], undefined, usePaid).estimate,
    submit: (recipe, token, usePaid = false) => enqueuePreview([recipe], token, null, undefined, usePaid)[0],
  })

  const status = () => ({ hasToken, maskedToken: hasToken ? 'pst-••••' : null })
  function emit<K extends keyof StudioEvents>(event: K, detail: StudioEvents[K]) {
    events.dispatchEvent(new CustomEvent(event, { detail }))
  }
  function setAccount(value: AccountState | null) {
    account = value
    emit('AccountUpdated', value)
  }

  function pausePending(expiredId?: string) {
    queue = queue.map((item) => item.status !== 'Pending' ? item : {
      ...item,
      status: 'Paused',
      error: item.id === expiredId ? '免费额度已变化，请重新确认费用后继续。' : item.error,
    })
    emit('QueueUpdated', [...queue])
  }

  function changeCredential(present: boolean) {
    hasToken = present
    approvalScope = newScope()
    if (queue.some((item) => item.status === 'Pending')) pausePending()
    setAccount(null)
  }

  function quotePreview(
    recipes: GenerationRecipe[], authoredSeed?: number | null, usePaid = false,
  ) {
    // An unlocked XY seed is drawn once for each sweep. Just as in queue::xy_recipes,
    // consent covers the authored seed (including null), not this random draw.
    const inputs = authoredSeed === undefined ? recipes : recipes.map((r) => ({ ...r, seed: authoredSeed }))
    const ordinary = inputs.filter(input => !retouch.jobs.has(input))
    // Price ordinary jobs together to retain Vibe deduplication. Keep the
    // original queue order when authorizing a mixed resume.
    const price = priceBatchLocal(ordinary, usePaid ? null : account)
    const { estimate } = price
    const edits = inputs.map(input => retouch.jobs.get(input))
    if (ordinary.length !== inputs.length) {
      let next = 0
      price.perItem = edits.map(edit => {
        if (!edit) return price.perItem[next++]
        if (edit.dir !== archiveRoot()) throw { code: 'InvalidArchiveDirectory' } satisfies StudioError
        retouch.source(edit.draft.sourceId)
        const editPrice = priceBatchLocal([edit.recipe], edit.usePaid ? null : account).estimate
        estimate.lineItems.push(...structuredClone(editPrice.lineItems))
        estimate.totalAnlas += editPrice.totalAnlas
        return editPrice.totalAnlas
      })
      estimate.allowPaidSpendToken = bindPreviewToken(approvalScope,
        JSON.stringify([estimate.allowPaidSpendToken, edits.map(job => job?.draft), estimate.lineItems]))
    } else if (estimate.allowPaidSpendToken) {
      estimate.allowPaidSpendToken = bindPreviewToken(approvalScope, estimate.allowPaidSpendToken)
    }
    return price
  }

  function batteryAllows(recipe: GenerationRecipe) {
    return !isV5Model(recipe.model) || account?.usageBattery?.available === true
  }

  function authorizePreview(
    recipes: GenerationRecipe[], token: string | null, authoredSeed?: number | null, usePaid = false,
  ) {
    const { estimate, perItem } = quotePreview(recipes, authoredSeed, usePaid)
    if (
      settings.anlasGuardrailEnabled
      && estimate.totalAnlas > 0
      && (!token || token !== estimate.allowPaidSpendToken)
    ) {
      emit('GuardrailConfirmationRequired', estimate)
      throw { code: 'GuardrailConfirmationRequired', data: estimate } satisfies StudioError
    }
    // Keep the quote's actual discounts in order. Reading the clock again
    // here could lose a discount if the account expired while hashing.
    let remaining = estimate.lineItems.find((line) => line.label === 'Opus free generation')?.quantity ?? 0
    for (const recipe of recipes) {
      if (retouch.jobs.has(recipe)) continue
      const eff = computeEffectiveState(recipe)
      if (remaining && !recipe.img2img && recipe.nSamples === 1 && eff.withinOpusPixelLimit && eff.withinOpusStepLimit && batteryAllows(recipe)) {
        discounted.add(recipe)
        remaining -= 1
      } else {
        discounted.delete(recipe)
      }
    }
    return perItem
  }

  function resolvePreview(recipe: GenerationRecipe, seed: number, medium: boolean): ResolvedPrompt {
    const entries = new Map(wildcards.map((w) => [w.name, w.entries]))
    function resolveText(text: string, addition = '') {
      const merged = appendPrompt(expandPreviewWildcards(text, entries), expandPreviewWildcards(addition, entries))
      return merged.replace(/\|\|([\s\S]*?)\|\|/g, (_, group: string) => {
        const options = group.split('|')
        return options[Math.floor(Math.random() * options.length)]
      })
    }
    const base = recipe.snippetIds.reduce((text, id) => {
      const snippet = snippets.find((s) => s.id === id)
      if (!snippet) throw { code: 'Validation', data: '请在工作台卸载缺失的词条后重新入队' } satisfies StudioError
      return appendPrompt(text, snippet.text)
    }, recipe.prompt)
    return {
      prompt: resolveText(base),
      negativePrompt: medium ? '' : resolveText(recipe.negativePrompt),
      seed,
      characters: recipe.characters.filter((c) => c.enabled).map(({ prompt, uc, position, enabled, outfit }) => ({
        position, enabled,
        prompt: resolveText(prompt, outfit?.prompt).replace('1girl', 'girl').replace('1boy', 'boy'),
        uc: medium ? '' : resolveText(uc, outfit?.negativePrompt),
      })).filter((c) => c.prompt !== ''),
    }
  }

  function enqueuePreview(
    recipes: GenerationRecipe[], token: string | null, sweepId: string | null,
    authoredSeed?: number | null, usePaid = false,
  ) {
    const perItem = authorizePreview(recipes, token, authoredSeed, usePaid)
    const created = recipes.map((recipe, index): QueueItem => ({
      id: retouch.jobs.get(recipe)?.id ?? previewId('q'),
      recipe,
      resolved: null,
      status: queuePaused ? 'Paused' : 'Pending',
      estimatedAnlas: perItem[index],
      error: null,
      sweepId,
      archivedImageIds: [],
      createdAt: Math.floor(Date.now() / 1000),
    }))
    queue = [...queue, ...created]
    emit('QueueUpdated', [...queue])
    runPreviewWorker()
    return created
  }

  function runPreviewWorker() {
    if (workerRunning || queuePaused) return
    const nextIdx = queue.findIndex((item) => item.status === 'Pending')
    if (nextIdx === -1) return
    workerRunning = true

    setTimeout(() => {
      if (queuePaused) {
        workerRunning = false
        return
      }
      const idx = queue.findIndex((item) => item.status === 'Pending')
      if (idx === -1) {
        workerRunning = false
        return
      }
      const runningItem = queue[idx]
      const { recipe } = runningItem
      const edit = retouch.jobs.get(recipe)
      if (discounted.has(recipe) && (!hasOpus(account) || !batteryAllows(recipe))) {
        workerRunning = false
        queuePaused = true
        pausePending(runningItem.id)
        return
      }
      const seed = recipe.seed ?? Math.floor(Math.random() * 0xffff_ffff)
      const { effectiveSteps: totalSteps, effectiveModel, effectiveMedium } = computeEffectiveState(recipe)
      let resolved: ResolvedPrompt
      try {
        if (edit) retouch.source(edit.draft.sourceId)
        resolved = edit ? {
          prompt: recipe.prompt, negativePrompt: effectiveMedium ? '' : recipe.negativePrompt,
          characters: recipe.characters.map(withoutCardSource), seed,
        } : resolvePreview(recipe, seed, effectiveMedium)
      } catch (error) {
        queue[idx] = { ...runningItem, status: 'Failed', resolved: null, error: errorMessage(error) }
        emit('QueueUpdated', [...queue])
        workerRunning = false
        runPreviewWorker()
        return
      }
      queue = queue.map((item, i) => (
        i === idx ? { ...item, status: 'Running', resolved } : item
      ))
      emit('QueueUpdated', [...queue])

      if (!edit) emit('DenoisingFrame', {
        step: Math.max(1, Math.floor(totalSteps / 2)),
        totalSteps,
        imageBase64: PREVIEW_PNG_BASE64,
      })

      const sourceUrl = edit && archivedDataUrls.get(edit.draft.sourceId)
      setTimeout(async () => {
        const current = queue.find((item) => item.id === runningItem.id)
        if (!current || current.status === 'Cancelled') {
          workerRunning = false
          runPreviewWorker()
          return
        }
        if (!edit) emit('DenoisingFrame', {
          step: totalSteps,
          totalSteps,
          imageBase64: PREVIEW_PNG_BASE64,
        })
        // Native archive_received indexes each sample in response order with
        // the same request-level resolved prompt and seed. XY always requests one.
        const tags = extractPromptTags(resolved)
        // Local edits are pasted back at source resolution. Director results
        // may have non-grid dimensions, and the preview models 4x pixel area.
        const scale = edit?.draft.tool === 'upscale' ? 2 : 1
        const width = edit ? edit.draft.selection?.width ?? recipe.width * scale : nearestGrid64(recipe.width)
        const height = edit ? edit.draft.selection?.height ?? recipe.height * scale : nearestGrid64(recipe.height)
        const records = Array.from({ length: edit?.roles.length ?? recipe.nSamples }, (_, ordinal): ArchivedImage => {
          const id = `img-${runningItem.id}-${ordinal}`
          return {
            id,
            path: edit ? `${edit.dir}/.nai-retouch/${id}.png` : `${archiveRoot()}/${id}.png`,
            isRetouch: Boolean(edit),
            model: effectiveModel,
            modelHash: isV5Model(effectiveModel) ? '657484A5' : '4BDE2A90',
            seed,
            width,
            height,
            tags: [...tags],
            starred: false,
            recipe: structuredClone(recipe),
            resolved: structuredClone(resolved),
            createdAt: Math.floor(Date.now() / 1000),
          }
        })
        for (const [index, record] of records.entries()) {
          const url = await artwork(width, height, index, edit?.draft, sourceUrl)
          archivedDataUrls.set(record.id, url)
        }
        const archivedImageIds = records.map((record) => record.id)
        // Publish the complete request before the first event. The gallery
        // displays newest first, while the queue retains response order.
        if (edit) records.forEach((image, ordinal) => retouch.record(image, edit, ordinal))
        archived = [...(edit ? records : records.reverse()), ...archived]
        queue = queue.map((item) => (
          item.id === runningItem.id
            ? { ...item, status: 'Completed', archivedImageIds, error: null }
            : item
        ))
        if (!edit) for (const id of archivedImageIds) emit('ArchiveIndexed', id)

        const sheet = sheets.get(recipe)
        if (runningItem.sweepId && sheet) {
          // A removed queue row may or may not have produced its cell. Only
          // successful archives count towards the original sheet dimensions.
          sheets.delete(recipe)
          sheet.remaining -= 1
          if (sheet.remaining === 0) {
            const gridId = previewId('xygrid')
            const { base } = sheet
            // The grid describes the authored base, never a particular cell's draws.
            const gridResolved: ResolvedPrompt = {
              prompt: base.prompt.trim() ? `xy-grid, ${base.prompt.trim()}` : 'xy-grid',
              negativePrompt: base.negativePrompt,
              seed,
              characters: base.characters.map(({ prompt, uc, position, enabled, outfit }) => ({
                position, enabled,
                prompt: appendPrompt(prompt, outfit?.prompt ?? ''),
                uc: appendPrompt(uc, outfit?.negativePrompt ?? ''),
              })),
            }
            const mounted = base.snippetIds.map((id) => snippets.find((s) => s.id === id)?.text)
            const gridRecord: ArchivedImage = {
              id: gridId,
              path: `${settings.archiveDir || '/Preview/Archive'}/${gridId}_xy_grid.png`,
              model: base.model,
              modelHash: null,
              seed,
              width: nearestGrid64(base.width) * sheet.columns,
              height: nearestGrid64(base.height) * sheet.rows,
              tags: extractPromptTags({ ...gridResolved, prompt: [gridResolved.prompt, ...mounted].join(', ') }),
              starred: false,
              recipe: base,
              resolved: gridResolved,
              createdAt: Math.floor(Date.now() / 1000),
            }
            archived = [gridRecord, ...archived]
            archivedDataUrls.set(gridId, archivedDataUrls.get(archivedImageIds[0])!)
            emit('ArchiveIndexed', gridRecord.id)
          }
        }

        emit('QueueUpdated', [...queue])
        workerRunning = false
        runPreviewWorker()
      }, 30)
    }, 5)
  }

  return {
    preview: true,
    retouch: retouch.ipc,
    checkForUpdate: () => Promise.reject('unavailable'),
    installUpdate: () => Promise.reject('unavailable'),
    async getBootstrapState() {
      return { settings: { ...settings }, token: status(), account }
    },
    async saveApiToken(token) {
      if (!/^pst-[!-~]+$/.test(token.trim())) throw { code: 'InvalidToken' } satisfies StudioError
      changeCredential(true)
      return status()
    },
    async clearApiToken() {
      changeCredential(false)
      return status()
    },
    async refreshAccountState() {
      if (!hasToken) throw { code: 'MissingToken' } satisfies StudioError
      if (!subscription) throw { code: 'PreviewOnly' } satisfies StudioError
      setAccount(subscription)
      return subscription
    },
    async updateSettings(next) {
      if (next.archiveDir.includes('pst-') || /(?:^|[\\/])\.nai-retouch(?:[\\/]|$)/i.test(next.archiveDir)) throw { code: 'InvalidArchiveDirectory' } satisfies StudioError
      settings = { ...next }
      return { ...settings }
    },
    async chooseArchiveDirectory() {
      return null
    },
    async estimateCost(recipe, count = 1) {
      if (!Number.isInteger(count) || count < 1 || count > 100) {
        throw { code: 'Validation', data: 'Batch size must be between 1 and 100' } satisfies StudioError
      }
      return quotePreview(Array.from({ length: count }, () => recipe)).estimate
    },
    async estimateXyCost(spec) {
      const cells = expandXyRecipesLocal(spec, snippets)
      return quotePreview(cells, spec.recipe.seed).estimate
    },
    async enqueueGeneration(recipe, count, allowPaidSpendToken = null) {
      if (!Number.isInteger(count) || count < 1 || count > 100) {
        throw { code: 'Validation', data: 'Batch size must be between 1 and 100' } satisfies StudioError
      }
      const recipes = Array.from({ length: count }, () => structuredClone(recipe))
      return enqueuePreview(recipes, allowPaidSpendToken, null)
    },
    async enqueueXySweep(spec, allowPaidSpendToken = null) {
      const cells = expandXyRecipesLocal(spec, snippets)
      const effective = computeEffectiveState(spec.recipe)
      // Resolve promotion before dropping private inputs from the sheet.
      const base: GenerationRecipe = structuredClone({
        ...spec.recipe,
        model: effective.effectiveModel,
        effort: effective.promotedToHigh ? 'high' : spec.recipe.effort,
        steps: effective.promotedToHigh ? effective.effectiveSteps : spec.recipe.steps,
        seed: cells[0].seed, nSamples: 1,
        img2img: null, preciseReferences: [], vibes: [],
      })
      const sheet = { base, columns: spec.x.values.length, rows: spec.y?.values.length ?? 1, remaining: cells.length }
      for (const cell of cells) sheets.set(cell, sheet)
      return enqueuePreview(cells, allowPaidSpendToken, previewId('xy'), spec.recipe.seed)
    },
    async listQueue() {
      return [...queue]
    },
    async pauseQueue() {
      queuePaused = true
      pausePending()
      return [...queue]
    },
    async resumeQueue(allowPaidSpendToken = null) {
      const runnable = queue
        .filter((item) => item.status === 'Paused' || item.status === 'Pending')
        .map((item) => item.recipe)
      const perItem = authorizePreview(runnable, allowPaidSpendToken)
      queuePaused = false
      let index = 0
      queue = queue.map((item) => (
        item.status === 'Paused' || item.status === 'Pending'
          ? { ...item, status: 'Pending', error: null, estimatedAnlas: perItem[index++] }
          : item
      ))
      emit('QueueUpdated', [...queue])
      runPreviewWorker()
      return [...queue]
    },
    async cancelQueueItem(id) {
      const found = queue.some((item) => item.id === id)
      if (!found) throw { code: 'NotFound', data: 'Queue item' } satisfies StudioError
      queue = queue.map((item) => {
        if (item.id !== id) return item
        // Running marks dispatch in the preview. Keep the in-flight result,
        // just as the native worker stages a response that raced cancellation.
        if (item.status === 'Running') return { ...item, error: '已请求取消。已发出的请求仍会等待结果并归档。' }
        if (item.status === 'Pending' || item.status === 'Paused') return { ...item, status: 'Cancelled', error: null }
        return item
      })
      emit('QueueUpdated', [...queue])
      return [...queue]
    },
    async retryQueueItem(id, allowPaidSpendToken = null) {
      const target = queue.find((item) => item.id === id)
      if (!target) throw { code: 'NotFound', data: 'Queue item' } satisfies StudioError
      if (['Pending', 'Running', 'Completed'].includes(target.status)) {
        throw { code: 'Validation', data: '排队中、生成中或已完成的任务不能重试。' } satisfies StudioError
      }
      if (target.id.startsWith('rt-') && target.status === 'MaybeProcessed') {
        throw { code: 'MaybeProcessed', data: '请核对余额和历史。' } satisfies StudioError
      }
      const [estimatedAnlas] = authorizePreview([target.recipe], allowPaidSpendToken)
      const nextStatus = queuePaused ? 'Paused' : 'Pending'
      queue = queue.map((item) => (
        item.id === id ? { ...item, status: nextStatus, error: null, estimatedAnlas } : item
      ))
      emit('QueueUpdated', [...queue])
      runPreviewWorker()
      return [...queue]
    },
    async removeQueueItem(id) {
      if (queue.some((item) => item.id === id && item.status === 'Running')) {
        throw { code: 'Validation', data: '请等待生成中的任务结束后再移除。' } satisfies StudioError
      }
      const before = queue.length
      queue = queue.filter((item) => item.id !== id)
      if (queue.length === before) throw { code: 'NotFound', data: 'Queue item' } satisfies StudioError
      emit('QueueUpdated', [...queue])
      return [...queue]
    },
    async clearFinishedQueue() {
      queue = queue.filter((item) => !['Completed', 'Failed', 'Cancelled'].includes(item.status))
      emit('QueueUpdated', [...queue])
      return [...queue]
    },
    async prepareVibeFromImage(imageBase64, name, informationExtracted, strength) {
      const dataUrl = imageBase64.startsWith('data:')
        ? imageBase64
        : `data:image/png;base64,${imageBase64}`
      return {
        id: previewId('vibe'),
        name: name.trim() || 'Vibe',
        imageBase64: dataUrl.split(',')[1] ?? imageBase64,
        thumbnail: dataUrl,
        encodings: [],
        informationExtracted,
        strength,
        mask: null,
        enabled: true,
      }
    },
    async importVibeFile(bytesBase64, fileName) {
      const bytes = decodeBase64Bytes(bytesBase64)
      return parseVibeBytes(bytes, fileName, settings.defaultModel)
    },
    async saveVibeBundle() { throw { code: 'PreviewOnly' } satisfies StudioError },
    async saveArchivedVibePng() { throw { code: 'PreviewOnly' } satisfies StudioError },
    async exportVibeBundle(vibes, asBundle, includeSources = false) {
      if (vibes.length === 0) {
        throw { code: 'Validation', data: 'At least one Vibe is required to export' } satisfies StudioError
      }
      const entries = await Promise.all(vibes.map((v) => previewVibeFile(v, includeSources)))
      return JSON.stringify(
        asBundle || vibes.length > 1
          ? { identifier: 'novelai-vibe-transfer-bundle', version: 1, vibes: entries }
          : entries[0],
        null,
        2,
      )
    },
    async reverseImportImage(bytesBase64) {
      return parseReverseImportPayload(bytesBase64)
    },
    async listArchivedImages(params = {}) {
      let items = archived.filter(retouch.visible)
      if (params.starredOnly) items = items.filter((img) => img.starred)
      if (params.model) items = items.filter((img) => img.model === params.model)
      const tag = cleanArchiveTag(params.tag ?? '')
      if (tag) items = items.filter((img) => img.tags.includes(tag))
      if (params.searchQuery?.trim()) {
        const needle = params.searchQuery.trim().toLowerCase()
        // Native search ORs an exact integer seed with literal text predicates.
        // Dates, decimal numbers and partial seeds may still match authored text.
        const seed = /^[+-]?\d+$/.test(needle) ? Number(needle) : null
        items = items.filter((img) => img.seed === seed || [
          JSON.stringify(img.tags), img.path, img.model, img.modelHash ?? '',
          img.recipe.prompt, img.resolved.prompt, img.recipe.negativePrompt, img.resolved.negativePrompt,
        ].some((field) => sqliteLower(field).includes(needle)))
      }
      const offset = params.offset ?? 0
      const limit = params.limit ?? 50
      return items.slice(offset, offset + limit)
    },
    async readArchiveThumbnail(id) {
      retouch.source(id)
      return archivedDataUrls.get(id) ?? ''
    },
    async getArchivedRecipe(id) {
      return structuredClone(retouch.source(id).recipe)
    },
    async getArchiveDetails(id) {
      const recipe = await this.getArchivedRecipe(id)
      const eff = computeEffectiveState(recipe)
      return {
        steps: eff.effectiveSteps, sampler: eff.effectiveSampler, scale: recipe.scale,
        prompt: recipe.prompt, negativePrompt: recipe.negativePrompt,
        characters: recipe.characters, canExportVibe: false,
      }
    },
    async readArchivedImageDataUrl(id) {
      retouch.source(id)
      const url = archivedDataUrls.get(id)
      if (!url) throw { code: 'NotFound', data: 'Archived image' } satisfies StudioError
      return url
    },
    async toggleArchivedStar(id, starred) {
      const idx = archived.findIndex((img) => img.id === id && retouch.current(img))
      if (idx === -1) throw { code: 'NotFound', data: 'Archived image' } satisfies StudioError
      archived[idx] = { ...archived[idx], starred }
      return archived[idx]
    },
    async deleteArchivedImage(id, deleteFile) {
      if (retouch.source(id).isRetouch) {
        if (deleteFile) throw { code: 'Validation', data: '微调版本只能移回历史。' } satisfies StudioError
        return retouch.ipc.setGallery([id], false)
      }
      archived = archived.filter((img) => img.id !== id)
      archivedDataUrls.delete(id)
    },
    async reindexArchive() {
      // All files in the in-memory archive are already indexed.
      return 0
    },
    async listSnippets() {
      return structuredClone(snippets)
    },
    async upsertSnippet(snippet) {
      const cleanName = snippet.name.trim()
      const cleanText = snippet.text.replace(/^[,\s]+|[,\s]+$/g, '')
      if (!cleanName || !cleanText) {
        throw { code: 'Validation', data: 'Snippet name and text are required' } satisfies StudioError
      }
      const id = snippet.id.trim() ? snippet.id : previewId('snip')
      // Only text_presets uses NOCASE. Legacy library names are case-sensitive.
      if (snippets.some((s) => s.id !== id && s.name === snippet.name)) {
        throw { code: 'Validation', data: 'Library name is already in use' } satisfies StudioError
      }
      const saved = { ...snippet, id }
      snippets = withSavedItem(snippets, saved)
      return { ...saved }
    },
    async deleteSnippet(id) {
      if (!snippets.some((s) => s.id === id)) {
        throw { code: 'NotFound', data: 'Library item' } satisfies StudioError
      }
      snippets = snippets.filter((s) => s.id !== id)
    },
    async listTextPresets() {
      return structuredClone(presets)
    },
    async upsertTextPreset(preset) {
      if (!validPreset(preset)) {
        throw { code: 'Validation', data: '请填写素材名称和有效的提示词' } satisfies StudioError
      }
      if (preset.id && !presets.some((p) => p.id === preset.id && p.kind === preset.kind)) {
        throw { code: 'NotFound', data: 'Library item' } satisfies StudioError
      }
      const name = preset.name.trim()
      if (presets.some((p) => p.id !== preset.id && p.kind === preset.kind && sqliteLower(p.name) === sqliteLower(name))) {
        throw { code: 'Validation', data: '此分类下已有同名素材，请换个名称' } satisfies StudioError
      }
      const saved = { ...preset, id: preset.id || previewId('preset'), name }
      presets = withSavedItem(presets, saved)
      return { ...saved }
    },
    async deleteTextPreset(id) {
      if (!presets.some((p) => p.id === id)) {
        throw { code: 'NotFound', data: 'Library item' } satisfies StudioError
      }
      presets = presets.filter((p) => p.id !== id)
    },
    async listCharacterCards() {
      return structuredClone(characterCards)
    },
    async upsertCharacterCard(card) {
      const cleanName = card.name.trim()
      if (!card.character.prompt.trim()) {
        throw { code: 'Validation', data: '请填写角色正向提示词' } satisfies StudioError
      }
      if (!cleanName) {
        throw { code: 'Validation', data: 'Library ID and name are required' } satisfies StudioError
      }
      const id = card.id.trim() ? card.id : previewId('card')
      if (characterCards.some((c) => c.id !== id && c.name === cleanName)) {
        throw { code: 'Validation', data: 'Library name is already in use' } satisfies StudioError
      }
      const saved = { ...card, id, name: cleanName, character: withoutCardSource(card.character) }
      characterCards = withSavedItem(characterCards, structuredClone(saved))
      return saved
    },
    async deleteCharacterCard(id) {
      if (!characterCards.some((c) => c.id === id)) {
        throw { code: 'NotFound', data: 'Library item' } satisfies StudioError
      }
      characterCards = characterCards.filter((c) => c.id !== id)
    },
    async listWildcards() {
      return structuredClone(wildcards)
    },
    async upsertWildcard(wildcard) {
      const normalizedName = wildcard.name.trim().replace(/^(?:__)+|(?:__)+$/g, '').trim()
      if (!normalizedName || normalizedName.includes('__') || /[,\r\n|]/.test(normalizedName)) {
        throw { code: 'Validation', data: 'Invalid wildcard name' } satisfies StudioError
      }
      const cleanedEntries = wildcard.entries.map((e) => e.trim()).filter(Boolean)
      if (cleanedEntries.length === 0) {
        throw { code: 'Validation', data: 'Wildcard needs at least one entry' } satisfies StudioError
      }
      const id = wildcard.id.trim() ? wildcard.id : previewId('wild')
      if (wildcards.some((w) => w.id !== id && w.name === normalizedName)) {
        throw { code: 'Validation', data: 'Library name is already in use' } satisfies StudioError
      }
      const saved = {
        ...wildcard,
        id,
        name: normalizedName,
        entries: cleanedEntries,
      }
      wildcards = withSavedItem(wildcards, saved)
      return structuredClone(saved)
    },
    async deleteWildcard(id) {
      if (!wildcards.some((w) => w.id === id)) {
        throw { code: 'NotFound', data: 'Library item' } satisfies StudioError
      }
      wildcards = wildcards.filter((w) => w.id !== id)
    },
    async suggestTags(query) {
      const q = query.trim().toLowerCase().replace(/\s+/g, '_')
      const rawQ = query.trim().toLowerCase()
      if (!rawQ) return PREVIEW_TAGS.slice(0, 8)
      const scored = PREVIEW_TAGS.map((item) => {
        let conf = 0
        if (item.tag === q || item.aliases.some((a) => a.toLowerCase() === rawQ)) conf = 1.0
        else if (item.tag.startsWith(q) || item.aliases.some((a) => a.toLowerCase().startsWith(rawQ))) conf = 0.9
        else if (item.tag.includes(`_${q}`)) conf = 0.75
        else if (item.tag.includes(q) || item.aliases.some((a) => a.toLowerCase().includes(rawQ))) conf = 0.5
        return { ...item, confidence: conf }
      }).filter((item) => item.confidence > 0)
      scored.sort((a, b) => b.confidence - a.confidence || b.count - a.count || a.tag.localeCompare(b.tag))
      return scored
    },
    async adjustTagWeight(prompt, selectionStart, selectionEnd, delta) {
      return adjustTagWeightPure(prompt, selectionStart, selectionEnd, delta)
    },
    async listen(event, handler) {
      const receive = (e: Event) => handler((e as CustomEvent).detail)
      events.addEventListener(event, receive)
      return () => events.removeEventListener(event, receive)
    },
  }
}

export function createStudioIpc(): StudioIpc {
  if (typeof window === 'undefined') return createPreviewIpc()
  const host = window as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } }
  return typeof host.__TAURI_INTERNALS__?.invoke === 'function' ? desktop : createPreviewIpc()
}

export const ipc = createStudioIpc()

// Do not render native exceptions or remote bodies (they may contain sensitive input).
export function errorMessage(error: unknown): string {
  switch ((error as StudioError | null)?.code) {
    case 'MissingToken': return '请先添加 API 令牌。'
    case 'InvalidToken': return '请输入以 pst- 开头的完整令牌，不能包含空格。'
    case 'VaultUnavailable': return '无法访问系统凭据库，请解锁后重试。'
    case 'AccountChanged': return '令牌已更换，请重新验证连接。'
    case 'Database': return '无法读写本地设置或索引，请检查磁盘和访问权限。'
    case 'DatabaseInUse': return '工作室已在运行，请切换到已打开的窗口。'
    case 'InvalidArchiveDirectory': return '请选择有效的本地文件夹。'
    case 'Unauthorized': return 'NovelAI 拒绝了此令牌，请更新令牌后再试。'
    case 'Network': return '无法连接到 NovelAI，请检查网络后再试。'
    case 'InvalidSubscription': return '无法读取订阅信息，请稍后重试。'
    case 'HttpStatus': return 'NovelAI 服务暂时不可用，请稍后刷新。'
    case 'RateLimited': return '请求过于频繁，请稍后重试。'
    case 'InsufficientAnlas': return 'Anlas 余额不足，无法完成此次请求。'
    case 'GuardrailConfirmationRequired': return '此操作需要消耗 Anlas，请确认消费明细后再继续。'
    case 'Validation': return `参数校验未通过：${(error as { data: string }).data}`
    case 'Protocol': return `协议解析失败：${(error as { data: string }).data}`
    case 'NoMetadata': return '未在该图片中检测到 NovelAI 生成元数据。'
    case 'NotFound': return '未找到请求的目标资源。'
    case 'Io': return '本地文件读写失败，请检查目录权限与磁盘空间。'
    case 'MaybeProcessed': return '连接在服务端响应前中断，请求可能已扣费，已停止自动重试。'
    case 'PreviewOnly': return '浏览器预览无法验证订阅，请在桌面应用中连接。'
    case 'NotImplemented': return '当前功能尚未启用。'
    default: return '操作未完成，请重试。'
  }
}
