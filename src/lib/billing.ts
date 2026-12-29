import type { AccountState, CostEstimate, GenerationRecipe, ModelId, UsageBatteryState } from '../types/domain'
import {
  computeEffectiveState, hasOpus, modelDisplayName, nearestGrid64, OPUS_FREE_MAX_PIXELS, OPUS_FREE_MAX_STEPS,
} from './recipe'

export function formatCount(value: number): string {
  return value.toLocaleString('en-US')
}

// Line-item labels form part of the native approval token. Translate only for display.
export function priceKind(label: string) {
  if (label === 'Opus free generation') return 'free'
  if (label.startsWith('Generation (')) return 'base'
  if (label === 'Precise Reference per image') return 'reference'
  if (label === 'Vibe slots beyond four') return 'vibeSlots'
  if (label === 'New Vibe encodings') return 'encoding'
  return 'other'
}

export function priceLabel(label: string): string {
  switch (priceKind(label)) {
    case 'free': return 'Opus 基础生成减免'
    case 'base': {
      const model = label.slice('Generation ('.length, -1)
      return `基础生成 · ${modelDisplayName(model as ModelId) || model}`
    }
    case 'reference': return '精准参考 · 逐图计费'
    case 'vibeSlots': return '第 5 个起的 Vibe · 逐图计费'
    case 'encoding': return 'Vibe 编码 · 同批去重'
    case 'other': return label
  }
}

export function freeGenerationCount(estimate?: CostEstimate | null): number {
  return estimate?.lineItems.find((line) => line.label === 'Opus free generation')?.quantity ?? 0
}

export function billedDimensions(recipe: Pick<GenerationRecipe, 'width' | 'height'>) {
  const width = nearestGrid64(recipe.width)
  const height = nearestGrid64(recipe.height)
  return { width, height, pixels: width * height }
}

// An explicit availability flag can disagree with a rounded percentage.
// Preserve a returned boost above 100%, but never infer entitlement from the gauge.
export function batteryValue(usage?: UsageBatteryState) {
  const percent = usage?.percent
  if (usage?.available === false && percent !== 0) return '不可用'
  if (percent == null || !Number.isFinite(percent) || percent < 0) {
    return usage?.available ? '可用' : '—'
  }
  if (percent < 1 && (percent > 0 || usage?.available)) return '<1%'
  return `${Math.round(percent)}%`
}

export function opusStatus(account: AccountState | null) {
  if (!account) return '账户未验证'
  if (account.stale) return '账户信息待刷新'
  if (hasOpus(account)) return null
  if (account.tier >= 3 && account.expiresAt != null && account.expiresAt <= Date.now() / 1000) {
    return 'Opus 已过期'
  }
  return account.tier >= 3 || account.isOpus ? 'Opus 权益未核实' : '非 Opus 账户'
}

export function chargeReasons(recipe: GenerationRecipe, account: AccountState | null, estimate: CostEstimate | null) {
  const eff = computeEffectiveState(recipe)
  const reasons: string[] = []
  if (recipe.img2img) reasons.push('底图重绘按付费预估')
  if (eff.pixels > OPUS_FREE_MAX_PIXELS) reasons.push(`超过 ${formatCount(OPUS_FREE_MAX_PIXELS)} 像素`)
  if (eff.effectiveSteps > OPUS_FREE_MAX_STEPS) reasons.push(`超过 ${OPUS_FREE_MAX_STEPS} 步`)
  if (recipe.nSamples > 1) reasons.push(`单次 ${recipe.nSamples} 张`)
  const status = opusStatus(account)
  if (status) reasons.push(status)
  else if (eff.effectiveV5 && account?.usageBattery.available !== true) {
    reasons.push(account?.usageBattery.available === false ? 'V5 电量不可用' : 'V5 电量未知')
  }
  for (const line of estimate?.lineItems ?? []) {
    if (!line.totalAnlas) continue
    switch (priceKind(line.label)) {
      case 'reference': reasons.push(`精准参考 +${line.totalAnlas}`); break
      case 'vibeSlots': reasons.push(`Vibe 超额 +${line.totalAnlas}`); break
      case 'encoding': reasons.push(`Vibe 编码 +${line.totalAnlas}`); break
    }
  }
  return reasons
}

// Find the closest legal 64px pair to a proportional downscale. Never enlarge
// a side or change the repeat count, content, seed, model or conditioning data.
export function baseAdjustment(recipe: GenerationRecipe): Partial<Pick<GenerationRecipe, 'width' | 'height' | 'steps' | 'nSamples'>> | null {
  const { width, height, pixels } = billedDimensions(recipe)
  const changes: Partial<Pick<GenerationRecipe, 'width' | 'height' | 'steps' | 'nSamples'>> = {}
  if (pixels > OPUS_FREE_MAX_PIXELS) {
    const scale = Math.sqrt(OPUS_FREE_MAX_PIXELS / pixels)
    const targetW = width * scale
    const targetH = height * scale
    let best = Infinity
    for (let w = 64; w <= Math.min(4096, width); w += 64) {
      const h = Math.min(nearestGrid64(targetH), height, 4096, Math.floor(OPUS_FREE_MAX_PIXELS / w / 64) * 64)
      const distance = (w / targetW - 1) ** 2 + (h / targetH - 1) ** 2
      if (distance < best) {
        changes.width = w
        changes.height = h
        best = distance
      }
    }
  }
  if (computeEffectiveState(recipe).effectiveSteps > OPUS_FREE_MAX_STEPS) changes.steps = OPUS_FREE_MAX_STEPS
  if (recipe.nSamples > 1) changes.nSamples = 1
  return Object.keys(changes).length ? changes : null
}
