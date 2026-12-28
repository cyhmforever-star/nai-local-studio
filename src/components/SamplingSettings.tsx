import { useLayoutEffect, useState } from 'react'
import { ArrowLeftRight, Dices, Frame, Lock, SlidersHorizontal } from 'lucide-react'
import type { GenerationRecipe, QualityTags, UcPreset } from '../types/domain'
import { billedDimensions, formatCount } from '../lib/billing'
import {
  clampDimension64,
  MAX_PIXELS,
  NOISE_SCHEDULES,
  OPUS_FREE_MAX_PIXELS,
  OPUS_FREE_MAX_STEPS,
  QUALITY_OPTIONS,
  RESOLUTION_PRESETS,
  SAMPLER_OPTIONS,
  UC_PRESET_OPTIONS,
} from '../lib/recipe'
import type { ParameterControls } from './LeftInspector'
import { ParameterSlider } from './ParameterSlider'

interface DimensionProps extends Pick<ParameterControls, 'restoreRevision'> {
  axis: 'width' | 'height'
  value: number
  other: number
  onChange: (size: number) => void
}

function Dimension({ axis, value, other, restoreRevision, onChange }: DimensionProps) {
  // Keep an editable string so clearing and retyping a size never sends a
  // zero, a fraction or an unaligned value for quotation or generation.
  const [draft, setDraft] = useState<{
    text: string; start: number; applied: number; revision: number
  } | null>(null)
  // A drop can install a different recipe with the same rounded width while
  // the field is focused. Escape must never restore the previous recipe.
  useLayoutEffect(() => {
    if (draft && (draft.revision !== restoreRevision.current || draft.applied !== value)) setDraft(null)
  })
  const editing = draft?.applied === value ? draft : null
  const id = `recipe-${axis}`
  const label = axis === 'width' ? '宽度' : '高度'
  const showApplied = editing && Number(editing.text) !== value
  return (
    <div className="parameter-field">
      <label htmlFor={id}>
        {label} {showApplied ? <span id={`${id}-applied`}>实际 {value}</span> : 'px'}
      </label>
      <input
        id={id}
        type="number"
        min={64}
        max={4096}
        step={64}
        value={editing?.text ?? value}
        aria-label={`${label} ${axis === 'width' ? 'Width' : 'Height'}`}
        aria-describedby={showApplied ? `${id}-applied size-constraint` : 'size-constraint'}
        onChange={(event) => {
          const { value: text, valueAsNumber: raw } = event.target
          const start = editing?.start ?? value
          const applied = Number.isFinite(raw) && raw > 0
            ? clampDimension64(raw, other)
            : start
          setDraft({ text, start, applied, revision: restoreRevision.current })
          if (applied !== value) onChange(applied)
        }}
        onBlur={() => setDraft(null)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && editing && editing.start !== value) onChange(editing.start)
          if (event.key === 'Enter' || event.key === 'Escape') {
            event.preventDefault()
            event.currentTarget.blur()
          }
        }}
      />
    </div>
  )
}

export function SamplingSettings({
  recipe, onChangeRecipe, eff, sampleLimit: limit, invalidSamples, restoreRevision,
}: ParameterControls) {
  const noUcPreset = eff.effectiveMedium || recipe.negativeVerbatim
  const curated45 = recipe.model === 'nai-diffusion-4-5-curated'
  const ucValue = curated45 && recipe.ucPreset === 'furry' ? 'heavy' : recipe.ucPreset
  const quality = !eff.effectiveV5 && recipe.qualityTags === 'light' ? 'standard' : recipe.qualityTags
  const schedule = recipe.noiseSchedule || (eff.effectiveSampler === 'k_dpmpp_2m' ? 'exponential' : 'karras')
  const { width: appliedWidth, height: appliedHeight } = billedDimensions(recipe)
  const validSteps = Number.isInteger(eff.effectiveSteps) && eff.effectiveSteps >= 1 && eff.effectiveSteps <= 50

  function patch(changes: Partial<GenerationRecipe>) {
    onChangeRecipe((prev) => ({ ...prev, ...changes }))
  }

  return (
    <>
      <section className="panel-section parameter-section">
        <div className="section-header">
          <h3><Frame /> 图像规格</h3>
          <span className={!limit ? 'parameter-error' : eff.withinOpusPixelLimit ? 'parameter-caption' : 'parameter-paid'}>
            {formatCount(eff.pixels)} px
          </span>
        </div>
        <div className="resolution-presets" role="group" aria-label="官方分辨率预设">
          {RESOLUTION_PRESETS.map(({ label, width, height }) => {
            const paid = width * height > OPUS_FREE_MAX_PIXELS
            return (
              <button
                key={label}
                type="button"
                className={paid ? 'larger-size' : undefined}
                aria-label={paid ? `${label} · 付费` : label}
                aria-pressed={width === appliedWidth && height === appliedHeight}
                onClick={() => patch({ width, height })}
              >
                {!paid && (
                  <span className="preset-shape">
                    <i style={{ aspectRatio: `${width}/${height}` }} />
                    {label.split(' ')[0]}
                  </span>
                )}
                <span>{width}×{height}</span>
                {paid && <b>付费</b>}
              </button>
            )
          })}
        </div>
        <div className="dimension-row">
          <Dimension axis="width" value={recipe.width} other={recipe.height}
            restoreRevision={restoreRevision} onChange={(width) => patch({ width })} />
          <button
            type="button"
            className="icon-button"
            aria-label="交换宽高"
            title="交换宽度与高度"
            onClick={() => patch({ width: recipe.height, height: recipe.width })}
          >
            <ArrowLeftRight />
          </button>
          <Dimension axis="height" value={recipe.height} other={recipe.width}
            restoreRevision={restoreRevision} onChange={(height) => patch({ height })} />
        </div>
        <div id="size-constraint" className="parameter-caption">
          Opus 减免上限 · 单张 {formatCount(OPUS_FREE_MAX_PIXELS)} px / {OPUS_FREE_MAX_STEPS} 步
          {!limit ? <strong className="parameter-error">宽高须为正整数，面积不能超过 {formatCount(MAX_PIXELS)} px</strong>
            : !eff.withinOpusPixelLimit && <strong className="parameter-paid">超出面积，需付费</strong>}
          <span className="applied-dimensions" hidden={appliedWidth === recipe.width && appliedHeight === recipe.height}>
            按 64 px 对齐至 {appliedWidth} × {appliedHeight}
          </span>
        </div>
        <ParameterSlider
          id="recipe-steps"
          label="步数 Steps"
          value={eff.effectiveSteps}
          min={1} max={50} step={1} precision={0}
          disabled={eff.effectiveMedium}
          paid={validSteps && !eff.withinOpusStepLimit}
          hint={validSteps ? `超过 ${OPUS_FREE_MAX_STEPS} 步${eff.withinOpusStepLimit ? '付费' : '，需付费'}`
            : <strong className="parameter-error">请输入 1–50 的整数</strong>}
          onChange={(steps) => patch({ steps })}
        />
        <div className="sample-count">
          <label htmlFor="recipe-samples">单次张数</label>
          <select
            id="recipe-samples"
            aria-label="单次张数 Samples"
            value={recipe.nSamples}
            aria-invalid={invalidSamples}
            aria-describedby="samples-constraint"
            onChange={(e) => patch({ nSamples: Number(e.target.value) })}
          >
            {invalidSamples && <option value={recipe.nSamples} disabled>{recipe.nSamples} 张 · 超限</option>}
            {Array.from({ length: limit }, (_, index) => (
              <option key={index} value={index + 1}>
                {index + 1} 张{index > 0 ? ' · 付费' : ''}
              </option>
            ))}
          </select>
          <span id="samples-constraint" className={invalidSamples ? 'parameter-error'
            : recipe.nSamples > 1 ? 'parameter-paid' : 'parameter-caption'}>
            {!limit ? '尺寸无效' : invalidSamples ? `当前尺寸每次最多 ${limit} 张，请减少张数`
              : recipe.nSamples > 1 ? '单次多图按全价预估' : '2 张起付费'}
          </span>
        </div>
      </section>
      <section className="panel-section parameter-section">
        <div className="section-header">
          <h3><SlidersHorizontal /> 采样设置</h3>
        </div>
        <ParameterSlider
          id="recipe-scale"
          label="引导系数 CFG"
          min={0} max={Math.max(15, recipe.scale)} step={0.1} precision={1}
          value={recipe.scale} onChange={(scale) => patch({ scale })}
        />
        {!eff.effectiveMedium && (
          <ParameterSlider
            id="recipe-cfg-rescale"
            label="CFG Rescale"
            min={0} max={1} step={0.01}
            value={recipe.cfgRescale} onChange={(cfgRescale) => patch({ cfgRescale })}
          />
        )}
        <div className="parameter-pair">
          <div className="parameter-field">
            <label htmlFor="recipe-sampler">采样器</label>
            <select
              id="recipe-sampler"
              aria-label="采样器 Sampler"
              disabled={eff.effectiveMedium}
              value={eff.effectiveSampler}
              onChange={(e) => patch({ sampler: e.target.value })}
            >
              {SAMPLER_OPTIONS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </div>
          <div className="parameter-field">
            <label htmlFor="recipe-schedule">噪声调度</label>
            <select
              id="recipe-schedule"
              aria-label="噪声调度 Noise"
              disabled={eff.effectiveV5}
              value={eff.effectiveV5 ? 'karras' : schedule}
              title={eff.effectiveV5 ? 'V5 使用固定的 Karras 调度' : undefined}
              onChange={(e) => patch({ noiseSchedule: e.target.value })}
            >
              {NOISE_SCHEDULES.map((n) => <option key={n.value} value={n.value}>{n.label}</option>)}
            </select>
          </div>
        </div>
        <div className="parameter-field">
          <label htmlFor="recipe-seed">随机种子 Seed</label>
          <div className="parameter-seed">
            <input
              id="recipe-seed"
              className="mono-input"
              type="text"
              inputMode="numeric"
              placeholder="留空，每次随机"
              value={recipe.seed ?? ''}
              onChange={(e) => {
                const digits = e.target.value.replace(/\D/g, '').slice(0, 10)
                patch({ seed: digits ? Number(digits) : null })
              }}
            />
            <button
              type="button"
              className="icon-button"
              title="随机生成并锁定新种子"
              aria-label="抽取随机种子"
              onClick={() => patch({ seed: Math.floor(Math.random() * 4_294_967_295) })}
            >
              <Dices />
            </button>
            {recipe.seed !== null && (
              <button
                type="button"
                className="icon-button seed-lock"
                title="已锁定，点击恢复每次随机"
                aria-label="解锁随机种子"
                onClick={() => patch({ seed: null })}
              >
                <Lock />
              </button>
            )}
          </div>
        </div>
        <div className="parameter-pair">
          <div className="parameter-field">
            <label htmlFor="recipe-quality">质量词预设</label>
            <select
              id="recipe-quality"
              value={quality}
              onChange={(e) => patch({ qualityTags: e.target.value as QualityTags })}
            >
              {QUALITY_OPTIONS.filter((opt) => !opt.v5Only || eff.effectiveV5)
                .map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            </select>
          </div>
          <div className="parameter-field">
            <label htmlFor="recipe-uc-preset">反向词预设</label>
            <select
              id="recipe-uc-preset"
              disabled={noUcPreset}
              value={noUcPreset ? 'none' : ucValue}
              onChange={(e) => patch({ ucPreset: e.target.value as UcPreset })}
            >
              {UC_PRESET_OPTIONS.filter((opt) => !(curated45 && opt.value === 'furry'))
                .map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            </select>
          </div>
        </div>
        <div className="parameter-switches">
          <label className="checkbox-row">
            <input type="checkbox" checked={recipe.furryMode} onChange={(e) => patch({ furryMode: e.target.checked })} />
            Furry 模式 (fur dataset)
          </label>
          {!eff.effectiveMedium && (
            <label className="checkbox-row">
              <input type="checkbox" checked={recipe.negativeVerbatim} onChange={(e) => patch({ negativeVerbatim: e.target.checked })} />
              原样反向词 (跳过预设与 nsfw)
            </label>
          )}
          {!eff.effectiveV5 ? (
            <label className="checkbox-row">
              <input type="checkbox" checked={recipe.varietyPlus} onChange={(e) => patch({ varietyPlus: e.target.checked })} />
              Variety+ 多样性采样
            </label>
          ) : (
            <>
              <label className="checkbox-row">
                <input type="checkbox" checked={recipe.transparent} onChange={(e) => patch({ transparent: e.target.checked })} />
                透明背景 (Transparent PNG)
              </label>
              {recipe.transparent && (
                <label className="checkbox-row">
                  <input type="checkbox" checked={recipe.straightAlpha} onChange={(e) => patch({ straightAlpha: e.target.checked })} />
                  非预乘透明度 (Straight Alpha)
                </label>
              )}
              <label className="checkbox-row">
                <input type="checkbox" checked={recipe.autoText} onChange={(e) => patch({ autoText: e.target.checked })} />
                自动提取引号排版文本 (teXt:)
              </label>
            </>
          )}
        </div>
      </section>
    </>
  )
}
