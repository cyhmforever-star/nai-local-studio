import type {
  AccountState,
  CharacterPosition,
  CharacterPrompt,
  CostEstimate,
  CostLineItem,
  EffortMode,
  GenerationRecipe,
  ModelId,
  QualityTags,
  Snippet,
  StudioError,
  TagWeightAdjustment,
  UcPreset,
  XyParameter,
  XySweepSpec,
} from '../types/domain'
import { createVibeCounter, previewSpendToken } from './previewPricing'

export const MAX_PIXELS = 3_145_728
export const OPUS_FREE_MAX_PIXELS = 1_048_576
export const OPUS_FREE_MAX_STEPS = 28
export const MAX_SEED = 9_999_999_999
export const MAX_REFERENCES = 16
export const MAX_XY_CELLS = 40

// Match imaging::nearest_grid and max_samples. The editor's 4096px limit
// is separate from the native quote, which limits the snapped area.
export function nearestGrid64(value: number): number {
  return Math.max(64, Math.round(value / 64) * 64)
}

export function maxSamplesForPixels(pixels: number): number {
  if (!Number.isInteger(pixels) || pixels < 1 || pixels > MAX_PIXELS) return 0
  if (pixels <= 360_448) return 8
  if (pixels <= 409_600) return 6
  return 4
}

export interface ResolutionPreset {
  label: string
  tag: string
  width: number
  height: number
}

export const RESOLUTION_PRESETS: ResolutionPreset[] = [
  { label: '竖图 832×1216', tag: 'Opus 常用', width: 832, height: 1216 },
  { label: '横图 1216×832', tag: 'Opus 常用', width: 1216, height: 832 },
  { label: '方图 1024×1024', tag: 'Opus 上限', width: 1024, height: 1024 },
  { label: '大竖图 1024×1536', tag: '高清付费', width: 1024, height: 1536 },
  { label: '大横图 1536×1024', tag: '高清付费', width: 1536, height: 1024 },
]

export const SAMPLER_OPTIONS: { value: string; label: string }[] = [
  { value: 'k_euler_ancestral', label: 'Euler Ancestral' },
  { value: 'k_euler', label: 'Euler' },
  { value: 'k_dpmpp_2s_ancestral', label: 'DPM++ 2S Ancestral' },
  { value: 'k_dpmpp_2m_sde', label: 'DPM++ 2M SDE' },
  { value: 'k_dpmpp_2m', label: 'DPM++ 2M' },
  { value: 'k_dpmpp_sde', label: 'DPM++ SDE' },
]

export const NOISE_SCHEDULES: { value: string; label: string }[] = [
  { value: 'karras', label: 'Karras' },
  { value: 'exponential', label: 'Exponential' },
  { value: 'polyexponential', label: 'Polyexponential' },
]

export const MODEL_OPTIONS: {
  id: ModelId
  family: 'v5-full' | 'v5-curated' | 'v45-full' | 'v45-curated'
  label: string
  subtitle: string
  tokenBudget: number
}[] = [
  {
    id: 'nai-diffusion-5-full',
    family: 'v5-full',
    label: 'NAI Diffusion V5 Full',
    subtitle: 'Qwen3.5 · 32角色自由坐标 · 透明与服装参考',
    tokenBudget: 1471,
  },
  {
    id: 'nai-diffusion-5-curated',
    family: 'v5-curated',
    label: 'NAI Diffusion V5 Curated',
    subtitle: '精选数据集 · 纯净全年龄向生成',
    tokenBudget: 703,
  },
  {
    id: 'nai-diffusion-4-5-full',
    family: 'v45-full',
    label: 'NAI Diffusion V4.5 Full',
    subtitle: 'T5 · Vibe 氛围迁移 · 5×5 网格 6 角色',
    tokenBudget: 512,
  },
  {
    id: 'nai-diffusion-4-5-curated',
    family: 'v45-curated',
    label: 'NAI Diffusion V4.5 Curated',
    subtitle: 'V4.5 精选数据集 · 支持 Vibe 与精准参考',
    tokenBudget: 512,
  },
]

export const QUALITY_OPTIONS: { value: QualityTags; label: string; v5Only?: boolean }[] = [
  { value: 'standard', label: '标准 (Standard)' },
  { value: 'light', label: '轻量 (Light · V5)', v5Only: true },
  { value: 'none', label: '关闭 (None)' },
]

export const UC_PRESET_OPTIONS: { value: UcPreset; label: string }[] = [
  { value: 'heavy', label: '强力 (Heavy)' },
  { value: 'light', label: '轻量 (Light)' },
  { value: 'human', label: '人像增强 (Human Focus)' },
  { value: 'furry', label: 'Furry Focus' },
  { value: 'none', label: '关闭 (None)' },
]

export const XY_PARAMETER_OPTIONS: {
  value: XyParameter
  label: string
  placeholder: string
}[] = [
  { value: 'snippet', label: '词条片段 (Snippet)', placeholder: '每行或逗号分隔词条 / id:<snippet>' },
  { value: 'sampler', label: '采样器 (Sampler)', placeholder: 'k_euler_ancestral, k_dpmpp_2m_sde' },
  { value: 'scale', label: 'CFG 引导系数 (Scale)', placeholder: '4.5, 6.0, 7.5 或 4-8:2' },
  { value: 'steps', label: '采样步数 (Steps)', placeholder: '16, 23, 28 或 16-28:6' },
  { value: 'effort', label: 'V5 算力档位 (Effort)', placeholder: 'medium, high' },
  { value: 'referenceStrength', label: '精准参考强度 (Reference Strength)', placeholder: '0.4, 0.7, 1.0' },
  { value: 'vibeStrength', label: 'Vibe 强度 (Vibe Strength)', placeholder: '0.3, 0.6, 0.9' },
]

export function isV5Model(model: ModelId): boolean {
  return (
    model === 'nai-diffusion-5-full'
    || model === 'nai-diffusion-5-full-medium'
    || model === 'nai-diffusion-5-curated'
  )
}

export function isV5FullFamily(model: ModelId): boolean {
  return model === 'nai-diffusion-5-full' || model === 'nai-diffusion-5-full-medium'
}

export function modelDisplayName(model: ModelId, effort?: EffortMode): string {
  switch (model) {
    case 'nai-diffusion-5-full':
      return effort === 'medium' ? 'V5 Full (Medium)' : 'V5 Full'
    case 'nai-diffusion-5-full-medium':
      return 'V5 Full (Medium)'
    case 'nai-diffusion-5-curated':
      return 'V5 Curated'
    case 'nai-diffusion-4-5-full':
      return 'V4.5 Full'
    case 'nai-diffusion-4-5-curated':
      return 'V4.5 Curated'
  }
}

export function createDefaultRecipe(defaultModel: ModelId = 'nai-diffusion-5-full'): GenerationRecipe {
  const v5 = isV5Model(defaultModel)
  const medium = defaultModel === 'nai-diffusion-5-full-medium'
  return {
    model: defaultModel,
    effort: medium ? 'medium' : 'high',
    prompt: '',
    negativePrompt: '',
    width: 832,
    height: 1216,
    steps: 23,
    scale: v5 ? 7 : 5,
    cfgRescale: 0,
    sampler: 'k_euler_ancestral',
    noiseSchedule: 'karras',
    seed: null,
    nSamples: 1,
    qualityTags: 'standard',
    ucPreset: 'heavy',
    negativeVerbatim: false,
    furryMode: false,
    transparent: false,
    straightAlpha: true,
    autoText: v5,
    varietyPlus: false,
    img2img: null,
    useCoords: false,
    characters: [],
    preciseReferences: [],
    vibes: [],
    normalizeReferenceStrengthMultiple: true,
    snippetIds: [],
  }
}

export interface EffectiveRecipeState {
  requestedMedium: boolean
  activeReferenceCount: number
  activeVibeCount: number
  promotedToHigh: boolean
  effectiveModel: ModelId
  effectiveMedium: boolean
  effectiveV5: boolean
  effectiveSteps: number
  effectiveSampler: string
  vibesSuspendedByRef: boolean
  vibesSuspendedByV5: boolean
  vibesSuspended: boolean
  maxCharacters: number
  pixels: number
  withinOpusPixelLimit: boolean
  withinOpusStepLimit: boolean
  tokenBudget: number
}

export function computeEffectiveState(recipe: GenerationRecipe): EffectiveRecipeState {
  const activeReferenceCount = recipe.preciseReferences.filter((r) => r.enabled).length
  const activeVibeCount = recipe.vibes.filter((v) => v.enabled).length
  const requestedMedium =
    recipe.model === 'nai-diffusion-5-full-medium'
    || (recipe.model === 'nai-diffusion-5-full' && recipe.effort === 'medium')
  const promotedToHigh = requestedMedium && activeReferenceCount > 0
  const effectiveModel: ModelId = promotedToHigh
    ? 'nai-diffusion-5-full'
    : requestedMedium
      ? 'nai-diffusion-5-full-medium'
      : recipe.model
  const effectiveMedium = effectiveModel === 'nai-diffusion-5-full-medium'
  const effectiveV5 = isV5Model(effectiveModel)
  const effectiveSteps = effectiveMedium
    ? 14
    : promotedToHigh && recipe.steps === 14
      ? 28
      : recipe.steps
  const effectiveSampler = effectiveMedium || recipe.sampler === 'ddim' || recipe.sampler === 'ddim_v3'
    ? 'k_euler_ancestral' : recipe.sampler
  const vibesSuspendedByV5 = effectiveV5
  const vibesSuspendedByRef = !effectiveV5 && activeReferenceCount > 0
  const vibesSuspended = vibesSuspendedByV5 || vibesSuspendedByRef
  const maxCharacters = effectiveV5 ? 32 : 6
  const pixels = [recipe.width, recipe.height].every((n) => Number.isInteger(n) && n > 0)
    ? nearestGrid64(recipe.width) * nearestGrid64(recipe.height) : 0
  const withinOpusPixelLimit = pixels > 0 && pixels <= OPUS_FREE_MAX_PIXELS
  const withinOpusStepLimit = Number.isInteger(effectiveSteps) && effectiveSteps >= 1 && effectiveSteps <= OPUS_FREE_MAX_STEPS
  const tokenBudget = effectiveModel === 'nai-diffusion-5-curated'
    ? 703
    : effectiveV5
      ? 1471
      : 512

  return {
    requestedMedium,
    activeReferenceCount,
    activeVibeCount,
    promotedToHigh,
    effectiveModel,
    effectiveMedium,
    effectiveV5,
    effectiveSteps,
    effectiveSampler,
    vibesSuspendedByRef,
    vibesSuspendedByV5,
    vibesSuspended,
    maxCharacters,
    pixels,
    withinOpusPixelLimit,
    withinOpusStepLimit,
    tokenBudget,
  }
}

export function clampDimension64(value: number, otherSide = 832): number {
  if (!Number.isFinite(value)) return 832
  const maxAllowedSide = Math.max(64, Math.floor(MAX_PIXELS / nearestGrid64(otherSide) / 64) * 64)
  return Math.min(4096, nearestGrid64(value), maxAllowedSide)
}

// 1:1 mirror of snap() in src-tauri/src/protocol/prompt.rs
export const V45_GRID_CENTERS = [0.1, 0.3, 0.5, 0.7, 0.9] as const

export function snapV45Coord(value: number): number {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0.5))
  const index = Math.min(4, Math.max(0, Math.floor(5 * clamped)))
  return V45_GRID_CENTERS[index]
}

export function snapV45Position(pos: CharacterPosition): CharacterPosition {
  return {
    x: snapV45Coord(pos.x),
    y: snapV45Coord(pos.y),
  }
}

export function clampFreePosition(pos: CharacterPosition): CharacterPosition {
  return {
    x: Math.round(Math.min(1, Math.max(0, pos.x)) * 1000) / 1000,
    y: Math.round(Math.min(1, Math.max(0, pos.y)) * 1000) / 1000,
  }
}

export function coordToGridLabel(pos: CharacterPosition): string {
  const colIdx = Math.min(4, Math.max(0, Math.floor(5 * Math.min(1, Math.max(0, pos.x)))))
  const rowIdx = Math.min(4, Math.max(0, Math.floor(5 * Math.min(1, Math.max(0, pos.y)))))
  const col = ['A', 'B', 'C', 'D', 'E'][colIdx]
  return `${col}${rowIdx + 1}`
}

const DEFAULT_CHARACTER_SLOTS: readonly [number, number][] = [
  [0.5, 0.5], [0.3, 0.5], [0.7, 0.5], [0.1, 0.5], [0.9, 0.5],
  [0.5, 0.7], [0.5, 0.3], [0.7, 0.7], [0.3, 0.7], [0.7, 0.3],
  [0.3, 0.3], [0.5, 0.1], [0.5, 0.9], [0.1, 0.7], [0.9, 0.7],
  [0.1, 0.3], [0.9, 0.3], [0.3, 0.1], [0.3, 0.9], [0.7, 0.1],
  [0.7, 0.9], [0.1, 0.1], [0.1, 0.9], [0.9, 0.1], [0.9, 0.9],
]

export function nextDefaultCharacterPosition(
  characters: CharacterPrompt[],
  freeform: boolean,
): CharacterPosition {
  const taken = characters
    .filter((c) => c.enabled && c.position !== null)
    .map((c) => c.position!)
  for (const [x, y] of DEFAULT_CHARACTER_SLOTS) {
    const occupied = taken.some((p) => (
      freeform
        ? Math.hypot(p.x - x, p.y - y) < 0.1
        : snapV45Coord(p.x) === x && snapV45Coord(p.y) === y
    ))
    if (!occupied) return { x, y }
  }
  return { x: 0.5, y: 0.5 }
}

// 1:1 mirror of adjust_tag_weight in src-tauri/src/tags/weight.rs
export function adjustTagWeightPure(
  prompt: string,
  selectionStart: number,
  selectionEnd: number,
  delta: number,
): TagWeightAdjustment {
  const a = Math.max(0, Math.min(selectionStart, selectionEnd, prompt.length))
  const b = Math.max(a, Math.min(Math.max(selectionStart, selectionEnd), prompt.length))
  const unchanged = (): TagWeightAdjustment => ({ prompt, selectionStart: a, selectionEnd: b })

  const commaLeft = prompt.slice(0, a).lastIndexOf(',')
  const left = commaLeft === -1 ? 0 : commaLeft + 1
  const commaRight = prompt.slice(b).indexOf(',')
  const right = commaRight === -1 ? prompt.length : b + commaRight
  const raw = prompt.slice(left, right)
  const tag = raw.trim()
  if (!tag || !Number.isFinite(delta)) return unchanged()

  let weight = 1.0
  let inner = tag
  const sepIdx = tag.indexOf('::')
  if (sepIdx !== -1) {
    const prefix = tag.slice(0, sepIdx)
    const body = tag.slice(sepIdx + 2)
    const parsed = Number(prefix)
    if (!prefix.trim() || !Number.isFinite(parsed) || !body.endsWith('::')) {
      return unchanged()
    }
    const candidate = body.slice(0, -2)
    if (!candidate.trim() || candidate.includes('::')) {
      return unchanged()
    }
    weight = parsed
    inner = candidate
  }

  const next = Math.round((weight + delta) * 100) / 100
  if (!Number.isFinite(next)) return unchanged()

  const replacement = Math.abs(next - 1.0) < 1e-6
    ? inner
    : `${(next === 0 ? 0 : next).toFixed(2).replace(/\.?0+$/, '')}::${inner}::`
  const start = left + (raw.length - raw.trimStart().length)
  const updated = prompt.slice(0, start) + replacement + prompt.slice(start + tag.length)
  return {
    prompt: updated,
    selectionStart: start,
    selectionEnd: start + replacement.length,
  }
}

export interface AutocompleteTokenSpan {
  query: string
  replaceStart: number
  replaceEnd: number
}

export function extractAutocompleteToken(text: string, caret: number): AutocompleteTokenSpan | null {
  const pos = Math.max(0, Math.min(caret, text.length))
  let start = pos
  while (start > 0 && !',\n|'.includes(text[start - 1])) {
    start -= 1
  }
  let end = pos
  while (end < text.length && !',\n|'.includes(text[end])) {
    end += 1
  }

  const leadingSpaces = text.slice(start, pos).length - text.slice(start, pos).trimStart().length
  let replaceStart = start + leadingSpaces
  let replaceEnd = end

  // Preserve numeric weight wrapper such as `1.2::银发::` or `1.2::白发:: ` while typing inside it.
  const beforeCaret = text.slice(replaceStart, pos)
  const weightMatch = /^(-?\d+(?:\.\d+)?)::/.exec(beforeCaret)
  if (weightMatch) {
    replaceStart += weightMatch[0].length
  }
  let trimmedEnd = replaceEnd
  while (trimmedEnd > pos && /\s/.test(text[trimmedEnd - 1])) {
    trimmedEnd -= 1
  }
  if (text.slice(pos, trimmedEnd).endsWith('::')) {
    replaceEnd = trimmedEnd - 2
  }

  const rawQuery = text.slice(replaceStart, pos).replace(/[{}[\]]/g, '').trim()
  if (!rawQuery || rawQuery.startsWith('__')) return null
  return {
    query: rawQuery,
    replaceStart,
    replaceEnd: Math.max(pos, replaceEnd),
  }
}

export function applyAutocompleteSuggestion(
  text: string,
  span: AutocompleteTokenSpan,
  tag: string,
): { text: string; caret: number } {
  const before = text.slice(0, span.replaceStart)
  const after = text.slice(span.replaceEnd)
  const insideWeightClose = after.startsWith('::')
  const hasCommaAfter = /^\s*,/.test(insideWeightClose ? after.slice(2) : after)
  if (insideWeightClose) {
    const suffix = hasCommaAfter ? after : `::, ${after.slice(2).trimStart()}`
    const inserted = `${before}${tag}${insideWeightClose && hasCommaAfter ? '' : ''}`
    if (hasCommaAfter) {
      const nextText = `${before}${tag}${after}`
      return { text: nextText, caret: before.length + tag.length + 2 }
    }
    const nextText = `${inserted}${suffix}`
    return { text: nextText, caret: before.length + tag.length + 4 }
  }
  const needsComma = after.trim().length === 0 || !hasCommaAfter
  const insertion = needsComma ? `${tag}, ` : tag
  const trimmedAfter = needsComma ? after.replace(/^\s+/, '') : after
  const nextText = `${before}${insertion}${trimmedAfter}`
  return {
    text: nextText,
    caret: before.length + insertion.length,
  }
}

export function detectPromptSyntaxTokens(text: string): {
  wildcards: string[]
  randomizers: number
  approxTokens: number
} {
  const wildcards = Array.from(
    new Set(Array.from(text.matchAll(/__([a-zA-Z0-9_\u4e00-\u9fa5-]+)__/g), (m) => m[1])),
  )
  const randomizers = Array.from(text.matchAll(/\|\|[^|]+(?:\|[^|]+)+\|\|/g)).length
  const cleaned = text.trim()
  const approxTokens = cleaned
    ? Math.max(1, Math.ceil(cleaned.split(/[\s,]+/).filter(Boolean).length * 1.35))
    : 0
  return { wildcards, randomizers, approxTokens }
}

// Parse XY values supporting comma lists, line lists (for snippets), and START-END:STEP numeric ranges.
export function parseXyValues(parameter: XyParameter, rawInput: string): string[] {
  const trimmed = rawInput.trim()
  if (!trimmed) return []
  if (parameter === 'snippet' && trimmed.includes('\n')) {
    return trimmed
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  }
  const parts = trimmed
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean)

  if (
    parameter === 'scale'
    || parameter === 'steps'
    || parameter === 'referenceStrength'
    || parameter === 'vibeStrength'
  ) {
    const expanded: string[] = []
    for (const part of parts) {
      const rangeMatch = /^(-?\d+(?:\.\d+)?)\s*-\s*(-?\d+(?:\.\d+)?)(?::(-?\d+(?:\.\d+)?))?$/.exec(part)
      if (rangeMatch) {
        const start = Number(rangeMatch[1])
        const end = Number(rangeMatch[2])
        const step = rangeMatch[3] !== undefined ? Number(rangeMatch[3]) : 1
        if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(step) || step <= 0 || end < start) {
          expanded.push(part)
          continue
        }
        const count = Math.floor((end - start) / step + 1e-9) + 1
        if (count > MAX_XY_CELLS + 1) {
          for (let i = 0; i < MAX_XY_CELLS + 1; i += 1) {
            expanded.push(String(Number((start + i * step).toPrecision(12))))
          }
          continue
        }
        for (let i = 0; i < count; i += 1) {
          const val = start + i * step
          // Leave fractional steps visible so the quote rejects the invalid axis.
          expanded.push(String(Number(val.toPrecision(12))))
        }
      } else {
        expanded.push(part)
      }
    }
    return expanded
  }
  return parts
}

// Standalone preview only. Desktop quotes and confirmations come from StudioCore.
const AREA_COEFF = 2.951823174884865e-6
const STEP_AREA_COEFF = 5.753298233447344e-7
const MAX_PER_SAMPLE = 140

function invalidQuote(data: string): never {
  throw { code: 'Validation', data } satisfies StudioError
}

// Match protocol::presets::GenerationPlan::new. Only effective settings and
// active conditioning sources participate, including after an XY axis change.
function validatePlan(recipe: GenerationRecipe, eff: EffectiveRecipeState) {
  const { pixels, effectiveSampler, effectiveSteps, effectiveV5 } = eff
  const { nSamples, scale, cfgRescale, noiseSchedule, seed, img2img } = recipe
  if ((!isV5FullFamily(recipe.model) && !MODEL_OPTIONS.some((option) => option.id === recipe.model))
    || (recipe.effort !== 'high' && recipe.effort !== 'medium')) invalidQuote('不支持的模型或算力档位')
  const limit = maxSamplesForPixels(pixels)
  if (!pixels) invalidQuote('图片宽高必须是正整数')
  if (!limit) invalidQuote('对齐后的面积不能超过 3,145,728 像素')
  if (!Number.isInteger(nSamples) || nSamples < 1 || nSamples > limit) {
    invalidQuote(`当前分辨率每次请求可生成 1 至 ${limit} 张图片`)
  }
  if (!SAMPLER_OPTIONS.some((option) => option.value === effectiveSampler)) {
    invalidQuote('不支持的采样器')
  }
  if (!effectiveV5 && noiseSchedule !== '' && !NOISE_SCHEDULES.some((option) => option.value === noiseSchedule)) {
    invalidQuote('不支持的噪声调度')
  }
  const vibes = eff.vibesSuspended ? [] : recipe.vibes.filter((v) => v.enabled)
  if (eff.activeReferenceCount > MAX_REFERENCES || vibes.length > MAX_REFERENCES) {
    invalidQuote('最多可启用 16 张精准参考图或 16 个 Vibe')
  }
  if (recipe.preciseReferences.some((ref) => ref.enabled && (!Number.isFinite(ref.strength) || !Number.isFinite(ref.fidelity)))
    || vibes.some((v) => !Number.isFinite(v.strength) || !inRange(v.informationExtracted, 0.01, 1))) {
    invalidQuote('精准参考或 Vibe 参数无效')
  }
  if (!Number.isInteger(recipe.steps) || !inRange(recipe.steps, 0, 0xffff_ffff)
    || !inRange(effectiveSteps, 1, 50)
    || (seed !== null && (!Number.isInteger(seed) || !inRange(seed, 0, MAX_SEED)))) {
    invalidQuote('有效步数必须为 1 至 50，种子必须为不超过 10 位的非负整数')
  }
  if (!Number.isFinite(scale) || scale < 0 || !inRange(cfgRescale, 0, 1)) {
    invalidQuote('CFG 或 CFG Rescale 参数无效')
  }
  if (img2img && (!inRange(img2img.strength, 0.01, 0.99) || !inRange(img2img.noise, 0, 0.99))) {
    invalidQuote('Img2Img 强度或噪声参数无效')
  }
  if (recipe.characters.filter((c) => c.enabled).length > eff.maxCharacters) {
    invalidQuote(`当前模型最多可启用 ${eff.maxCharacters} 个角色`)
  }
  return vibes
}

function inRange(value: number, min: number, max: number): boolean {
  return Number.isFinite(value) && value >= min && value <= max
}

export function hasOpus(account: AccountState | null): boolean {
  if (account?.isOpus !== true || account.stale) return false
  const privileged = typeof account.accountType === 'string'
    && ['business', 'service', 'support', 'admin'].includes(account.accountType.toLowerCase())
  return privileged || (Number.isInteger(account.tier) && account.tier >= 3
    && account.expiresAt !== null && Number.isSafeInteger(account.expiresAt)
    && account.expiresAt > Math.floor(Date.now() / 1000))
}

export function previewUnitAnlas(
  eff: Pick<EffectiveRecipeState, 'pixels' | 'effectiveMedium' | 'effectiveV5' | 'effectiveSteps'>,
  strength: number,
) {
  const { pixels } = eff
  const base = eff.effectiveMedium
    ? (AREA_COEFF * pixels + STEP_AREA_COEFF * pixels * 23.0) / 1.75
    : Math.ceil(AREA_COEFF * pixels + STEP_AREA_COEFF * pixels * eff.effectiveSteps)
  const multiplier = eff.effectiveV5 ? 1.5 : 1.0
  const unit = Math.max(2, Math.ceil(base * multiplier * strength))
  if (unit > MAX_PER_SAMPLE) invalidQuote(`单张费用 ${unit} Anlas 超过 ${MAX_PER_SAMPLE} Anlas 上限`)
  return unit
}

export function priceBatchLocal(
  recipes: GenerationRecipe[],
  account: AccountState | null,
): { estimate: CostEstimate; perItem: number[] } {
  const lineItems: CostLineItem[] = []
  const perItem: number[] = []
  let totalAnlas = 0
  const countEncoding = createVibeCounter()

  function addItem(label: string, quantity: number, unitAnlas: number) {
    if (quantity <= 0) return
    const itemTotal = quantity * unitAnlas
    const existing = lineItems.find((i) => i.label === label && i.unitAnlas === unitAnlas)
    if (existing) {
      existing.quantity += quantity
      existing.totalAnlas += itemTotal
    } else {
      lineItems.push({ label, quantity, unitAnlas, totalAnlas: itemTotal })
    }
    totalAnlas += itemTotal
  }

  for (const recipe of recipes) {
    const before = totalAnlas
    const eff = computeEffectiveState(recipe)
    const activeVibes = validatePlan(recipe, eff)
    const strength = recipe.img2img ? recipe.img2img.strength : 1.0
    const unit = previewUnitAnlas(eff, strength)
    const opusFree = hasOpus(account)
      && !recipe.img2img
      && recipe.nSamples === 1
      && eff.withinOpusPixelLimit
      && eff.withinOpusStepLimit
      && (!eff.effectiveV5 || account?.usageBattery?.available === true)
    const discount = opusFree ? 1 : 0
    const paidSamples = Math.max(0, recipe.nSamples - discount)
    addItem('Opus free generation', discount, 0)
    addItem(`Generation (${eff.effectiveModel})`, paidSamples, unit)
    addItem('Precise Reference per image', eff.activeReferenceCount * recipe.nSamples, 5)

    addItem('Vibe slots beyond four', Math.max(0, activeVibes.length - 4) * recipe.nSamples, 2)

    const uncached = activeVibes.reduce((count, vibe) => count + countEncoding(vibe, eff.effectiveModel), 0)
    addItem('New Vibe encodings', uncached, 2)
    perItem.push(totalAnlas - before)
  }

  const estimate = {
    totalAnlas,
    lineItems,
    allowPaidSpendToken: totalAnlas > 0 ? previewSpendToken(recipes, lineItems) : null,
  }
  return { estimate, perItem }
}

export function estimateBatchCostLocal(
  recipes: GenerationRecipe[],
  account: AccountState | null,
): CostEstimate {
  return priceBatchLocal(recipes, account).estimate
}

export function estimateCostLocal(
  recipeOrRecipes: GenerationRecipe | GenerationRecipe[],
  account: AccountState | null,
): CostEstimate {
  return estimateBatchCostLocal(
    Array.isArray(recipeOrRecipes) ? recipeOrRecipes : [recipeOrRecipes],
    account,
  )
}

/** Trim only join edges. Commas inside weights, lettering or choices belong to the author. */
export function appendPrompt(current: string, addition: string): string {
  const fragment = addition.replace(/^[,\s]+|[,\s]+$/g, '')
  if (!fragment) return current
  const head = current.replace(/[,\s]+$/g, '')
  return head ? `${head}, ${fragment}` : fragment
}

const XY_SAMPLERS = new Map<string, string>([
  ...SAMPLER_OPTIONS.map(({ value, label }): [string, string] => [label.toLowerCase(), value]),
  ...SAMPLER_OPTIONS.map(({ value }): [string, string] => [value.slice(2), value]),
  ['euler_a', 'k_euler_ancestral'], ['euler-a', 'k_euler_ancestral'],
])

export function expandXyRecipesLocal(spec: XySweepSpec, snippets: readonly Snippet[]): GenerationRecipe[] {
  const rows = spec.y ? spec.y.values.length : 1
  const cols = spec.x.values.length
  const total = rows * cols
  if (total < 1 || total > MAX_XY_CELLS) {
    throw { code: 'Validation', data: 'An XY sweep requires 1 to 40 cells' }
  }
  if (spec.y && spec.y.parameter === spec.x.parameter) {
    throw { code: 'Validation', data: 'XY axes must vary different parameters' }
  }
  const requireFinite = (raw: string): number => {
    const parsed = Number(raw)
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) || !Number.isFinite(parsed)) {
      throw { code: 'Validation', data: 'Expected a finite XY value' }
    }
    return parsed
  }

  const base = computeEffectiveState(spec.recipe)
  const applyAxis = (r: GenerationRecipe, param: XyParameter, raw: string) => {
    const val = raw.trim()
    switch (param) {
      case 'snippet': {
        // Match native XY axes. Bare saved IDs and id: mount a snippet,
        // while text: forces literal text even if it matches a saved ID.
        const explicit = val.startsWith('id:')
        const literal = val.startsWith('text:')
        const id = explicit ? val.slice(3).trim() : val
        const saved = !literal && snippets.some((s) => s.id === id)
        if (explicit || saved) {
          if (!id) throw { code: 'Validation', data: '请填写 XY 词条 ID' }
          if (!saved) throw { code: 'NotFound', data: 'XY 词条已不存在，请重新选择。' }
          r.snippetIds.push(id)
        } else {
          const text = literal ? val.slice(5) : val
          if (!/[^,\s]/.test(text)) throw { code: 'Validation', data: '请填写 XY 词条内容' }
          r.prompt = appendPrompt(r.prompt, text)
          delete r.promptGroup
        }
        break
      }
      case 'sampler': {
        const sampler = XY_SAMPLERS.get(val.toLowerCase().replace(/^k_/, ''))
        if (!sampler) invalidQuote('不支持的 XY 采样器')
        r.sampler = sampler
        break
      }
      case 'scale':
        r.scale = requireFinite(val)
        if (r.scale < 0) invalidQuote('XY 引导系数不能为负数')
        break
      case 'steps':
        if (!/^\+?\d+$/.test(val) || !inRange(Number(val), 1, 50)) invalidQuote('XY 步数必须是 1 至 50 的整数')
        r.steps = Number(val)
        break
      case 'effort': {
        if (!isV5FullFamily(spec.recipe.model)) invalidQuote('XY 算力档位仅适用于 V5 Full')
        const lower = val.toLowerCase()
        if (lower !== 'medium' && lower !== 'high') {
          throw { code: 'Validation', data: 'XY effort must be high or medium' }
        }
        r.effort = lower
        r.model = lower === 'medium' ? 'nai-diffusion-5-full-medium' : 'nai-diffusion-5-full'
        break
      }
      case 'referenceStrength': {
        if (!base.activeReferenceCount) invalidQuote('XY 精准参考强度需要启用参考图')
        const strength = requireFinite(val)
        r.preciseReferences = r.preciseReferences.map((ref) => (
          ref.enabled ? { ...ref, strength } : ref
        ))
        break
      }
      case 'vibeStrength': {
        if (base.vibesSuspended || !base.activeVibeCount) invalidQuote('XY Vibe 强度需要在 V4.5 下启用 Vibe')
        const strength = requireFinite(val)
        r.vibes = r.vibes.map((vibe) => (
          vibe.enabled ? { ...vibe, strength } : vibe
        ))
        break
      }
    }
  }

  const lockedSeed = spec.recipe.seed ?? Math.floor(Math.random() * 0xffff_ffff)
  const out: GenerationRecipe[] = []
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const cell = structuredClone(spec.recipe)
      cell.seed = lockedSeed
      cell.nSamples = 1
      applyAxis(cell, spec.x.parameter, spec.x.values[col])
      if (spec.y) applyAxis(cell, spec.y.parameter, spec.y.values[row])
      out.push(cell)
    }
  }
  return out
}

export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'))
    reader.onabort = () => reject(new Error('File read cancelled'))
    reader.readAsDataURL(file)
  })
}

export async function fileToBase64(file: File): Promise<string> {
  const dataUrl = await fileToDataUrl(file)
  const sep = dataUrl.indexOf(';base64,')
  return sep !== -1 ? dataUrl.slice(sep + 8) : dataUrl
}

export function formatPostCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  if (count >= 1_000) return `${Math.round(count / 1_000)}K`
  return String(count)
}
