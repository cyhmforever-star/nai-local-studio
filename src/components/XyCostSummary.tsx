import { ChevronDown } from 'lucide-react'
import { billedDimensions, formatCount, opusStatus, priceKind } from '../lib/billing'
import {
  computeEffectiveState,
  OPUS_FREE_MAX_PIXELS,
  OPUS_FREE_MAX_STEPS,
} from '../lib/recipe'
import type { AccountState, CostEstimate, XySweepSpec } from '../types/domain'
import { CostBreakdown } from './CostBreakdown'

// Only steps and effort axes can change a cell's effective steps. Never clone
// reference images or invent per-cell charges from an aggregate native quote.
function stepSummary({ recipe, x, y }: XySweepSpec) {
  const axes = [x, y]
  const steps = axes.find((axis) => axis?.parameter === 'steps')?.values.map(Number) ?? [recipe.steps]
  const efforts = axes.find((axis) => axis?.parameter === 'effort')?.values
  const actual = new Set<number>()
  let medium = false
  let promoted = false
  for (const value of efforts ?? [null]) {
    for (const count of steps) {
      const cell = { ...recipe, steps: count }
      if (value) {
        cell.effort = value.toLowerCase() === 'medium' ? 'medium' : 'high'
        cell.model = cell.effort === 'medium' ? 'nai-diffusion-5-full-medium' : 'nai-diffusion-5-full'
      }
      const state = computeEffectiveState(cell)
      medium ||= state.effectiveMedium
      promoted ||= state.promotedToHigh
      actual.add(state.effectiveSteps)
    }
  }
  const values = [...actual].sort((a, b) => a - b)
  const label = values.length <= 3 ? values.join('、') : `${values[0]}–${values.at(-1)}`
  return {
    label,
    overLimit: values.some((v) => v > OPUS_FREE_MAX_STEPS),
    promoted,
    fixedMedium: medium && axes.some((axis) => axis?.parameter === 'steps' || axis?.parameter === 'sampler'),
  }
}

function accountNote(account: AccountState | null | undefined, v5: boolean) {
  const status = account === undefined ? null : opusStatus(account)
  if (status) return status + '，按付费预估。'
  if (v5 && account && account.usageBattery.available !== true) {
    return account.usageBattery.available === false
      ? 'V5 免费电量不可用。'
      : 'V5 免费电量未知，暂按付费预估。'
  }
  return v5 ? 'V5 需有电量，逐格核验。' : 'V4.5 无需 V5 免费电量。'
}

export function XyCostSummary({ spec, estimate, account }: {
  spec: XySweepSpec
  estimate: CostEstimate
  account?: AccountState | null
}) {
  const { pixels } = billedDimensions(spec.recipe)
  const steps = stepSummary(spec)
  const v5 = computeEffectiveState(spec.recipe).effectiveV5
  let free = 0
  let paid = 0
  let extra = 0
  for (const line of estimate.lineItems) {
    switch (priceKind(line.label)) {
      case 'free': free += line.quantity; break
      case 'base': paid += line.quantity; break
      case 'reference':
      case 'vibeSlots':
      case 'encoding': extra += line.totalAnlas
    }
  }

  return (
    <div className="xy-billing">
      <details className="xy-breakdown">
        <summary>
          <span className="xy-price-groups">
            {free + paid > 0 && <span>基础生成</span>}
            {free > 0 && <strong className="xy-discount">{free} 格减免</strong>}
            {paid > 0 && <strong className="xy-charged">{paid} 格收费</strong>}
            {extra > 0 && <strong className="xy-charged">附加费 {formatCount(extra)} Anlas</strong>}
          </span>
          <span className="xy-show-breakdown">费用明细 <ChevronDown /></span>
        </summary>
        <CostBreakdown estimate={estimate} />
      </details>
      <p className="xy-price-rules">
        <span>
          <span>每格 {formatCount(pixels)} 像素</span>
          {' · '}
          <span>有效 {steps.label} 步</span>
        </span>
        <span>
          Opus
          <span className={pixels > OPUS_FREE_MAX_PIXELS ? 'xy-charged' : undefined}>
            {' '}超过 {formatCount(OPUS_FREE_MAX_PIXELS)} 像素
          </span>
          {' 或 '}
          <span className={steps.overLimit ? 'xy-charged' : undefined}>
            达到 {OPUS_FREE_MAX_STEPS + 1} 步
          </span>
          即收取基础费。
        </span>
        {spec.recipe.img2img
          ? <span className="xy-charged">所有格均使用重绘底图，按付费预估。</span>
          : <span>{accountNote(account, v5)}</span>}
      </p>
      {steps.fixedMedium && (
        <p className="xy-charged">Medium 固定为 14 步和 Euler Ancestral，修改这些取值可能得到重复结果。</p>
      )}
      {steps.promoted && (
        <p className="xy-charged">精准参考使 Medium 自动升为 High，参考费另计。</p>
      )}
    </div>
  )
}
