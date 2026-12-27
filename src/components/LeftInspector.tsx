import { useLayoutEffect, useRef, type ChangeEvent } from 'react'
import { VIBE_FILES } from '../lib/importRecipe'
import type { Library } from '../lib/useLibrary'
import {
  AlertTriangle,
  ArrowLeftRight,
  Cpu,
  Dices,
  Download,
  FileUp,
  FolderOpen,
  ImagePlus,
  Layers,
  Lock,
  Sliders,
  Sparkles,
  Trash2,
  Unlock,
  Upload,
} from 'lucide-react'
import type {
  CharacterCard,
  EffortMode,
  GenerationRecipe,
  ModelId,
  PreciseRefType,
  PreciseReference,
  QualityTags,
  StudioSettings,
  TextPreset,
  UcPreset,
  VibeItem,
} from '../types/domain'
import {
  clampDimension64,
  computeEffectiveState,
  fileToDataUrl,
  isV5FullFamily,
  isV5Model,
  MAX_REFERENCES,
  MODEL_OPTIONS,
  NOISE_SCHEDULES,
  OPUS_FREE_MAX_PIXELS,
  QUALITY_OPTIONS,
  RESOLUTION_PRESETS,
  SAMPLER_OPTIONS,
  UC_PRESET_OPTIONS,
} from '../lib/recipe'
import { LibraryPanel } from './LibraryPanel'

interface LeftInspectorProps {
  recipe: GenerationRecipe
  restoreRevision: { current: number }
  settings: StudioSettings
  busy: boolean
  library: Library
  onChangeRecipe: (updater: (prev: GenerationRecipe) => GenerationRecipe) => void
  onPrepareVibeFromImage: (file: File) => Promise<void>
  onImportVibeFile: (file: File) => Promise<void>
  onExportVibes: (includeSources: boolean) => Promise<void>
  onChooseDirectory: () => void
  onInsertPromptToken: (token: string) => void
  onApplyPreset: (preset: TextPreset, target?: number) => void
  onApplyCharacterCard: (card: CharacterCard) => void
}

export function LeftInspector({
  recipe,
  restoreRevision,
  settings,
  busy,
  library,
  onChangeRecipe,
  onPrepareVibeFromImage,
  onImportVibeFile,
  onExportVibes,
  onChooseDirectory,
  onInsertPromptToken,
  onApplyPreset,
  onApplyCharacterCard,
}: LeftInspectorProps) {
  const eff = computeEffectiveState(recipe)
  const v5FullSelected = isV5FullFamily(recipe.model)
  const authoredEffort: EffortMode =
    recipe.model === 'nai-diffusion-5-full-medium' ? 'medium' : recipe.effort
  const baseRead = useRef(0)
  const referenceReads = useRef<{ revision: number; tail: Promise<void> } | null>(null)

  // Setting a workbench image, even if later cleared, supersedes the file picker.
  useLayoutEffect(() => () => { baseRead.current++ }, [recipe.img2img])
  useLayoutEffect(() => () => { referenceReads.current = null }, [])

  function selectModelFamily(target: ModelId) {
    onChangeRecipe((prev) => {
      const nextV5 = isV5Model(target)
      const prevV5 = isV5Model(prev.model)
      const scale = prevV5 !== nextV5 ? (nextV5 ? 7 : 5) : prev.scale
      const qualityTags: QualityTags =
        !nextV5 && prev.qualityTags === 'light' ? 'standard' : prev.qualityTags
      const ucPreset: UcPreset =
        target === 'nai-diffusion-4-5-curated' && prev.ucPreset === 'furry'
          ? 'heavy'
          : prev.ucPreset
      const nextModel: ModelId =
        target === 'nai-diffusion-5-full' && authoredEffort === 'medium'
          ? 'nai-diffusion-5-full-medium'
          : target
      let enabledCount = 0
      const characters = nextV5
        ? prev.characters
        : prev.characters.map((ch) => {
          if (!ch.enabled) return ch
          enabledCount += 1
          return enabledCount <= 6 ? ch : { ...ch, enabled: false }
        })
      return {
        ...prev,
        model: nextModel,
        scale,
        qualityTags,
        ucPreset,
        characters,
        autoText: nextV5 ? prev.autoText : false,
        transparent: nextV5 ? prev.transparent : false,
      }
    })
  }

  function selectEffort(mode: EffortMode) {
    onChangeRecipe((prev) => ({
      ...prev,
      effort: mode,
      model: mode === 'medium' ? 'nai-diffusion-5-full-medium' : 'nai-diffusion-5-full',
    }))
  }

  async function handleImg2ImgUpload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const revision = restoreRevision.current
    const request = ++baseRead.current
    const dataUrl = await fileToDataUrl(file).catch(() => null)
    if (request !== baseRead.current || revision !== restoreRevision.current) return
    if (!dataUrl) {
      library.notify('无法读取重绘底图，请重新选择图片。')
      return
    }
    onChangeRecipe((prev) => {
      if (prev.img2img !== recipe.img2img) return prev
      return {
        ...prev,
        img2img: {
          imageBase64: dataUrl,
          strength: prev.img2img?.strength ?? 0.65,
          noise: prev.img2img?.noise ?? 0.0,
        },
      }
    })
  }

  function handleReferenceUpload(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? [])
    e.target.value = ''
    if (files.length === 0) return
    // Read concurrently but append whole batches in selection order. A new
    // recipe must never wait for (or receive) a previous recipe's files.
    const revision = restoreRevision.current
    if (referenceReads.current?.revision !== revision) {
      referenceReads.current = { revision, tail: Promise.resolve() }
    }
    const queue = referenceReads.current
    const reading = Promise.all(files.slice(0, MAX_REFERENCES).map(fileToDataUrl)).catch(() => null)
    queue.tail = queue.tail.then(async () => {
      const urls = await reading
      if (queue !== referenceReads.current || revision !== restoreRevision.current) return
      if (!urls) {
        library.notify('有参考图无法读取，本批未添加，请重新选择图片。')
        return
      }
      onChangeRecipe((prev) => {
        const remaining = MAX_REFERENCES - prev.preciseReferences.length
        if (remaining <= 0) return prev
        const additions: PreciseReference[] = urls.slice(0, remaining).map((imageBase64) => ({
          imageBase64,
          kind: 'character&style',
          strength: 0.75,
          fidelity: 1.0,
          preferSameOutfit: false,
          enabled: true,
        }))
        return { ...prev, preciseReferences: [...prev.preciseReferences, ...additions] }
      })
    })
  }

  async function handleVibeImageInput(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    await onPrepareVibeFromImage(file)
  }

  async function handleVibeFileInput(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    await onImportVibeFile(file)
  }

  function updateReference(index: number, patch: Partial<PreciseReference>) {
    onChangeRecipe((prev) => ({
      ...prev,
      preciseReferences: prev.preciseReferences.map((r, i) => (i === index ? { ...r, ...patch } : r)),
    }))
  }

  function removeReference(index: number) {
    onChangeRecipe((prev) => ({
      ...prev,
      preciseReferences: prev.preciseReferences.filter((_, i) => i !== index),
    }))
  }

  function updateVibe(index: number, patch: Partial<VibeItem>) {
    onChangeRecipe((prev) => ({
      ...prev,
      vibes: prev.vibes.map((v, i) => (i === index ? { ...v, ...patch } : v)),
    }))
  }

  function removeVibe(index: number) {
    onChangeRecipe((prev) => ({
      ...prev,
      vibes: prev.vibes.filter((_, i) => i !== index),
    }))
  }

  const selectedModelCardId: ModelId = v5FullSelected ? 'nai-diffusion-5-full' : recipe.model

  function jumpTo(id: string) {
    const section = document.getElementById(id)
    section?.scrollIntoView?.({ block: 'start' })
    section?.focus({ preventScroll: true })
  }

  return (
    <aside className="left-inspector" aria-label="生成参数与参考控制">
      <nav className="inspector-jumps" aria-label="工作台快捷导航">
        <button type="button" aria-controls="studio-parameters" onClick={() => jumpTo('studio-parameters')}>
          <Sliders /> 参数与参考
        </button>
        <button type="button" aria-controls="studio-library" onClick={() => jumpTo('studio-library')}>
          <Layers /> 素材库
        </button>
      </nav>
      {/* 1. Model & Effort Selector */}
      <section className="panel-section" id="studio-parameters" tabIndex={-1}>
        <div className="section-header">
          <h3><Cpu /> 模型与算力档位</h3>
          <span className="meta-pill mono-token">{eff.tokenBudget} Tokens</span>
        </div>

        <div className="model-grid" role="group" aria-label="模型家族">
          {MODEL_OPTIONS.map((opt) => {
            const selected = selectedModelCardId === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                className={`model-card ${selected ? 'selected' : ''}`}
                aria-pressed={selected}
                onClick={() => selectModelFamily(opt.id)}
              >
                <span className="model-title">{opt.label.replace('NAI Diffusion ', '')}</span>
                <span className="model-sub">{opt.subtitle}</span>
              </button>
            )
          })}
        </div>

        {v5FullSelected && (
          <div className="effort-box">
            <div className="field-row-header">
              <span>V5 Effort 算力档位</span>
              <span className="muted-caption">
                {eff.effectiveMedium ? '固定 14 步 · Euler A' : '完整参数控制'}
              </span>
            </div>
            <div className="segmented-control" role="group" aria-label="V5 Effort Mode">
              <button
                type="button"
                aria-pressed={authoredEffort === 'medium'}
                className={authoredEffort === 'medium' ? 'active' : ''}
                onClick={() => selectEffort('medium')}
              >
                Medium <span>(14步极速)</span>
              </button>
              <button
                type="button"
                aria-pressed={authoredEffort === 'high'}
                className={authoredEffort === 'high' ? 'active' : ''}
                onClick={() => selectEffort('high')}
              >
                High <span>(标准高精)</span>
              </button>
            </div>

            {eff.promotedToHigh && (
              <div className="inline-banner gold" role="status">
                <Sparkles />
                <span>
                  已启用精准参考 · 本次运行自动升格为 <b>V5 High Effort</b>（按 High 标准计费并解锁步数与反向词）
                </span>
              </div>
            )}

            {eff.effectiveMedium && (
              <p className="subtle-note">
                V5 Medium 蒸馏档位固定 14 步与 Euler Ancestral，跳过反向词预设、自定义反向词与 CFG Rescale。
              </p>
            )}
          </div>
        )}
      </section>

      {/* 2. Resolution & Sampling */}
      <section className="panel-section">
        <div className="section-header">
          <h3><Sliders /> 分辨率与采样控制</h3>
          <span
            className={`status-tag ${eff.withinOpusPixelLimit ? 'mint' : 'gold'}`}
            title={`总像素 ${eff.pixels.toLocaleString('en-US')} px (Opus 免费上限 ${OPUS_FREE_MAX_PIXELS.toLocaleString('en-US')} px)`}
          >
            {eff.pixels.toLocaleString('en-US')} px · {eff.withinOpusPixelLimit ? 'Opus 免费窗口' : '超出免费面积'}
          </span>
        </div>

        <div className="preset-chips" role="group" aria-label="官方分辨率预设">
          {RESOLUTION_PRESETS.map((preset) => {
            const active = recipe.width === preset.width && recipe.height === preset.height
            return (
              <button
                key={preset.label}
                type="button"
                className={`chip-btn ${active ? 'active' : ''}`}
                aria-pressed={active}
                onClick={() => onChangeRecipe((prev) => ({
                  ...prev,
                  width: preset.width,
                  height: preset.height,
                }))}
              >
                {preset.label}
              </button>
            )
          })}
        </div>

        <div className="dimension-row">
          <div className="num-field">
            <label htmlFor="recipe-width">宽度 Width</label>
            <input
              id="recipe-width"
              type="number"
              min={64}
              max={4096}
              step={64}
              value={recipe.width}
              onChange={(e) => {
                const raw = Number(e.target.value)
                if (Number.isFinite(raw) && raw > 0) {
                  onChangeRecipe((prev) => ({ ...prev, width: raw }))
                }
              }}
              onBlur={() => onChangeRecipe((prev) => ({
                ...prev,
                width: clampDimension64(prev.width, prev.height),
              }))}
            />
          </div>
          <button
            type="button"
            className="icon-button swap-btn"
            aria-label="交换宽高"
            title="交换宽度与高度 (64px 对齐)"
            onClick={() => onChangeRecipe((prev) => ({
              ...prev,
              width: prev.height,
              height: prev.width,
            }))}
          >
            <ArrowLeftRight />
          </button>
          <div className="num-field">
            <label htmlFor="recipe-height">高度 Height</label>
            <input
              id="recipe-height"
              type="number"
              min={64}
              max={4096}
              step={64}
              value={recipe.height}
              onChange={(e) => {
                const raw = Number(e.target.value)
                if (Number.isFinite(raw) && raw > 0) {
                  onChangeRecipe((prev) => ({ ...prev, height: raw }))
                }
              }}
              onBlur={() => onChangeRecipe((prev) => ({
                ...prev,
                height: clampDimension64(prev.height, prev.width),
              }))}
            />
          </div>
        </div>

        <div className="param-grid">
          <div className="slider-field">
            <div className="field-row-header">
              <label htmlFor="recipe-steps">步数 Steps</label>
              <span className="mono-readout">
                {eff.effectiveSteps}
                {eff.effectiveSteps <= 28 ? ' (≤28 Opus)' : ' (>28 计费)'}
              </span>
            </div>
            <input
              id="recipe-steps"
              type="range"
              min={1}
              max={50}
              step={1}
              disabled={eff.effectiveMedium}
              value={eff.effectiveSteps}
              onChange={(e) => onChangeRecipe((prev) => ({
                ...prev,
                steps: Number(e.target.value),
              }))}
            />
          </div>

          <div className="slider-field">
            <div className="field-row-header">
              <label htmlFor="recipe-scale">引导系数 CFG</label>
              <span className="mono-readout">{recipe.scale.toFixed(1)}</span>
            </div>
            <input
              id="recipe-scale"
              type="range"
              min={0}
              max={15}
              step={0.1}
              value={recipe.scale}
              onChange={(e) => onChangeRecipe((prev) => ({
                ...prev,
                scale: Number(e.target.value),
              }))}
            />
          </div>

          {!eff.effectiveMedium && (
            <div className="slider-field">
              <div className="field-row-header">
                <label htmlFor="recipe-cfg-rescale">CFG Rescale</label>
                <span className="mono-readout">{recipe.cfgRescale.toFixed(2)}</span>
              </div>
              <input
                id="recipe-cfg-rescale"
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={recipe.cfgRescale}
                onChange={(e) => onChangeRecipe((prev) => ({
                  ...prev,
                  cfgRescale: Number(e.target.value),
                }))}
              />
            </div>
          )}
        </div>

        <div className="two-col-fields">
          <div className="select-field">
            <label htmlFor="recipe-sampler">采样器 Sampler</label>
            <select
              id="recipe-sampler"
              disabled={eff.effectiveMedium}
              value={eff.effectiveSampler}
              onChange={(e) => onChangeRecipe((prev) => ({
                ...prev,
                sampler: e.target.value,
              }))}
            >
              {SAMPLER_OPTIONS.map((s) => (
                <option key={s.value} value={s.value}>{s.label}</option>
              ))}
            </select>
          </div>

          <div className="select-field">
            <label htmlFor="recipe-schedule">噪声调度 Noise</label>
            <select
              id="recipe-schedule"
              disabled={eff.effectiveV5}
              value={eff.effectiveV5 ? 'karras' : recipe.noiseSchedule}
              title={eff.effectiveV5 ? 'V5 官方协议固定发送 karras' : undefined}
              onChange={(e) => onChangeRecipe((prev) => ({
                ...prev,
                noiseSchedule: e.target.value,
              }))}
            >
              {NOISE_SCHEDULES.map((n) => (
                <option key={n.value} value={n.value}>{n.label}</option>
              ))}
            </select>
          </div>
        </div>

        <div className="seed-samples-row">
          <div className="seed-field">
            <label htmlFor="recipe-seed">随机种子 Seed</label>
            <div className="seed-input-group">
              <input
                id="recipe-seed"
                className="mono-input"
                type="text"
                inputMode="numeric"
                placeholder="随机 (留空自动抽取)"
                value={recipe.seed === null ? '' : String(recipe.seed)}
                onChange={(e) => {
                  const digits = e.target.value.replace(/\D/g, '').slice(0, 10)
                  onChangeRecipe((prev) => ({
                    ...prev,
                    seed: digits ? Number(digits) : null,
                  }))
                }}
              />
              <button
                type="button"
                className="icon-btn-sm"
                title="随机生成并锁定新种子"
                aria-label="抽取随机种子"
                onClick={() => onChangeRecipe((prev) => ({
                  ...prev,
                  seed: Math.floor(Math.random() * 4_294_967_294),
                }))}
              >
                <Dices />
              </button>
              <button
                type="button"
                className="icon-btn-sm"
                title={recipe.seed !== null ? '清空并恢复每次随机' : '锁定一个固定种子'}
                aria-label={recipe.seed !== null ? '解锁随机种子' : '锁定当前种子'}
                onClick={() => onChangeRecipe((prev) => ({
                  ...prev,
                  seed: prev.seed !== null ? null : Math.floor(Math.random() * 4_294_967_294),
                }))}
              >
                {recipe.seed !== null ? <Lock /> : <Unlock />}
              </button>
            </div>
          </div>

          <div className="samples-field">
            <label htmlFor="recipe-samples">单次张数</label>
            <select
              id="recipe-samples"
              aria-label="单次张数 Samples"
              value={recipe.nSamples}
              onChange={(e) => onChangeRecipe((prev) => ({
                ...prev,
                nSamples: Number(e.target.value),
              }))}
            >
              {[1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>{n} 张{n === 1 ? ' (Opus)' : ''}</option>
              ))}
            </select>
          </div>
        </div>

        <div className="two-col-fields">
          <div className="select-field">
            <label htmlFor="recipe-quality">质量词预设</label>
            <select
              id="recipe-quality"
              value={recipe.qualityTags}
              onChange={(e) => onChangeRecipe((prev) => ({
                ...prev,
                qualityTags: e.target.value as QualityTags,
              }))}
            >
              {QUALITY_OPTIONS
                .filter((opt) => !opt.v5Only || eff.effectiveV5)
                .map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
            </select>
          </div>

          <div className="select-field">
            <label htmlFor="recipe-uc-preset">反向词预设</label>
            <select
              id="recipe-uc-preset"
              disabled={eff.effectiveMedium}
              value={eff.effectiveMedium ? 'none' : recipe.ucPreset}
              onChange={(e) => onChangeRecipe((prev) => ({
                ...prev,
                ucPreset: e.target.value as UcPreset,
              }))}
            >
              {UC_PRESET_OPTIONS
                .filter((opt) => !(recipe.model === 'nai-diffusion-4-5-curated' && opt.value === 'furry'))
                .map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
            </select>
          </div>
        </div>

        <div className="toggle-matrix">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={recipe.furryMode}
              onChange={(e) => onChangeRecipe((prev) => ({ ...prev, furryMode: e.target.checked }))}
            />
            <span>Furry 模式 (fur dataset)</span>
          </label>

          {!eff.effectiveMedium && (
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={recipe.negativeVerbatim}
                onChange={(e) => onChangeRecipe((prev) => ({
                  ...prev,
                  negativeVerbatim: e.target.checked,
                }))}
              />
              <span>原样反向词 (跳过预设与 nsfw)</span>
            </label>
          )}

          {!eff.effectiveV5 && (
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={recipe.varietyPlus}
                onChange={(e) => onChangeRecipe((prev) => ({
                  ...prev,
                  varietyPlus: e.target.checked,
                }))}
              />
              <span>Variety+ 多样性采样</span>
            </label>
          )}

          {eff.effectiveV5 && (
            <>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={recipe.transparent}
                  onChange={(e) => onChangeRecipe((prev) => ({
                    ...prev,
                    transparent: e.target.checked,
                  }))}
                />
                <span>透明背景 (Transparent PNG)</span>
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={recipe.autoText}
                  onChange={(e) => onChangeRecipe((prev) => ({
                    ...prev,
                    autoText: e.target.checked,
                  }))}
                />
                <span>自动提取引号排版文本 (teXt:)</span>
              </label>
            </>
          )}
        </div>
      </section>

      {/* 3. Upload-Only Img2Img */}
      <section className="panel-section">
        <div className="section-header">
          <h3><ImagePlus /> Img2Img 底图重绘</h3>
          <span className="muted-caption">纯上传 Lanczos3 缩放</span>
        </div>

        {!recipe.img2img ? (
          <label className="upload-dropzone">
            <Upload />
            <span>选择本地图片作为 Img2Img 底图</span>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              aria-label="上传 Img2Img 底图"
              onChange={(e) => void handleImg2ImgUpload(e)}
            />
          </label>
        ) : (
          <div className="conditioning-card">
            <div className="cond-card-top">
              <img
                src={
                  recipe.img2img.imageBase64.startsWith('data:')
                    ? recipe.img2img.imageBase64
                    : `data:image/png;base64,${recipe.img2img.imageBase64}`
                }
                alt="Img2Img 底图预览"
                className="cond-thumb"
              />
              <div className="cond-meta">
                <strong>已载入重绘底图</strong>
                <span className="muted-caption">自动匹配 {recipe.width}×{recipe.height} · extra_noise_seed</span>
              </div>
              <button
                type="button"
                className="icon-btn-sm danger-icon"
                aria-label="清除 Img2Img 底图"
                onClick={() => onChangeRecipe((prev) => ({ ...prev, img2img: null }))}
              >
                <Trash2 />
              </button>
            </div>
            <div className="slider-field">
              <div className="field-row-header">
                <label htmlFor="img2img-strength">重绘幅度 Strength</label>
                <span className="mono-readout">{recipe.img2img.strength.toFixed(2)}</span>
              </div>
              <input
                id="img2img-strength"
                type="range"
                min={0.01}
                max={0.99}
                step={0.01}
                value={recipe.img2img.strength}
                onChange={(e) => onChangeRecipe((prev) => (
                  prev.img2img
                    ? { ...prev, img2img: { ...prev.img2img, strength: Number(e.target.value) } }
                    : prev
                ))}
              />
            </div>
            <div className="slider-field">
              <div className="field-row-header">
                <label htmlFor="img2img-noise">附加噪声 Noise</label>
                <span className="mono-readout">{recipe.img2img.noise.toFixed(2)}</span>
              </div>
              <input
                id="img2img-noise"
                type="range"
                min={0}
                max={0.99}
                step={0.01}
                value={recipe.img2img.noise}
                onChange={(e) => onChangeRecipe((prev) => (
                  prev.img2img
                    ? { ...prev, img2img: { ...prev.img2img, noise: Number(e.target.value) } }
                    : prev
                ))}
              />
            </div>
          </div>
        )}
      </section>

      {/* 4. Precise Reference Panel */}
      <section className="panel-section">
        <div className="section-header">
          <h3><Sparkles /> 精准参考 Precise Reference</h3>
          <span className="status-tag gold">
            {eff.activeReferenceCount}/{MAX_REFERENCES} · +5 Anlas/张
          </span>
        </div>

        <label className="upload-dropzone compact">
          <Upload />
          <span>添加精准参考图（V5 97桶裁剪 / V4.5 3桶适配）</span>
          <input
            type="file"
            multiple
            accept="image/png,image/jpeg,image/webp"
            aria-label="上传精准参考图"
            onChange={(e) => void handleReferenceUpload(e)}
          />
        </label>

        {recipe.preciseReferences.length > 0 && (
          <div className="conditioning-list">
            {recipe.preciseReferences.map((ref, idx) => (
              <div key={idx} className={`conditioning-card ${ref.enabled ? '' : 'muted-card'}`}>
                <div className="cond-card-top">
                  <img
                    src={
                      ref.imageBase64.startsWith('data:')
                        ? ref.imageBase64
                        : `data:image/png;base64,${ref.imageBase64}`
                    }
                    alt={`精准参考 ${idx + 1}`}
                    className="cond-thumb"
                  />
                  <div className="cond-meta">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        aria-label={`启用精准参考 ${idx + 1}`}
                        checked={ref.enabled}
                        onChange={(e) => updateReference(idx, { enabled: e.target.checked })}
                      />
                      <span>参考 #{idx + 1}</span>
                    </label>
                    <select
                      aria-label={`精准参考类型 ${idx + 1}`}
                      value={!eff.effectiveV5 && ref.kind === 'outfit' ? 'character' : ref.kind}
                      onChange={(e) => updateReference(idx, { kind: e.target.value as PreciseRefType })}
                    >
                      <option value="character&style">角色与画风 (Character & Style)</option>
                      <option value="character">角色外貌 (Character)</option>
                      <option value="style">画风笔触 (Style)</option>
                      {eff.effectiveV5 && <option value="outfit">服装迁移 (Outfit · V5)</option>}
                    </select>
                  </div>
                  <button
                    type="button"
                    className="icon-btn-sm danger-icon"
                    aria-label={`移除精准参考 ${idx + 1}`}
                    onClick={() => removeReference(idx)}
                  >
                    <Trash2 />
                  </button>
                </div>

                {eff.effectiveV5 && (ref.kind === 'character' || ref.kind === 'character&style') && (
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={ref.preferSameOutfit}
                      onChange={(e) => updateReference(idx, { preferSameOutfit: e.target.checked })}
                    />
                    <span>保持同款服装 (Prefer Same Outfit)</span>
                  </label>
                )}

                <div className="slider-field">
                  <div className="field-row-header">
                    <span>参考强度 Strength</span>
                    <span className="mono-readout">{ref.strength.toFixed(2)}</span>
                  </div>
                  <input
                    type="range"
                    aria-label={`精准参考强度 ${idx + 1}`}
                    min={0.05}
                    max={1.5}
                    step={0.05}
                    value={ref.strength}
                    onChange={(e) => updateReference(idx, { strength: Number(e.target.value) })}
                  />
                </div>

                {!eff.effectiveV5 ? (
                  <div className="slider-field">
                    <div className="field-row-header">
                      <span>保真度 Fidelity</span>
                      <span className="mono-readout">{ref.fidelity.toFixed(2)}</span>
                    </div>
                    <input
                      type="range"
                      aria-label={`精准参考保真度 ${idx + 1}`}
                      min={0}
                      max={1}
                      step={0.05}
                      value={ref.fidelity}
                      onChange={(e) => updateReference(idx, { fidelity: Number(e.target.value) })}
                    />
                  </div>
                ) : (
                  <p className="subtle-note">V5 官方协议固定保真度 Fidelity = 1.0</p>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 5. V4.5 Vibe Transfer Panel */}
      <section className="panel-section" aria-label="Vibe 氛围迁移">
        <div className="section-header">
          <h3>Vibe 氛围迁移 (V4.5)</h3>
          <span className="meta-pill">
            {recipe.vibes.filter((v) => v.enabled).length}/{MAX_REFERENCES}
          </span>
        </div>

        {eff.activeReferenceCount > 0 ? (
          <div className="inline-banner amber" role="status">
            <AlertTriangle />
            <span>Vibe 已自动挂起 (启用精准参考时暂停发送)</span>
          </div>
        ) : eff.effectiveV5 ? (
          <div className="inline-banner muted" role="status">
            <AlertTriangle />
            <span>Vibe 已自动挂起 (当前为 V5 模型，切换回 V4.5 时自动恢复已存 Vibe)</span>
          </div>
        ) : null}

        <div className="vibe-toolbar">
          <label className="chip-btn file-chip">
            <Upload /> 从图片创建 Vibe
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              aria-label="上传图片提取 Vibe"
              onChange={(e) => void handleVibeImageInput(e)}
            />
          </label>
          <label className="chip-btn file-chip">
            <FileUp /> 导入 Vibe 文件或 PNG 卡
            <input
              type="file"
              accept={VIBE_FILES}
              aria-label="导入 Vibe 文件"
              onChange={(e) => void handleVibeFileInput(e)}
            />
          </label>
          {recipe.vibes.length > 0 && (
            <button
              type="button"
              className="chip-btn"
              title="只导出已有编码；不会发送新的付费请求。"
              onClick={() => void onExportVibes(false)}
            >
              <Download /> 导出 Vibe 包（仅向量）
            </button>
          )}
        </div>

        {recipe.vibes.some((v) => v.imageBase64 || v.mask || v.thumbnail) && (
          <details className="vibe-backup">
            <summary>私用备份（含参考素材）</summary>
            <p className="subtle-note">将写入原图、缩略图和遮罩，请勿公开分享。未编码的素材也能备份，不产生费用。</p>
            <button type="button" className="chip-btn" onClick={() => void onExportVibes(true)}>
              <Download /> 含原图和遮罩另存
            </button>
          </details>
        )}

        {recipe.vibes.length > 1 && (
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={recipe.normalizeReferenceStrengthMultiple}
              onChange={(e) => onChangeRecipe((prev) => ({
                ...prev,
                normalizeReferenceStrengthMultiple: e.target.checked,
              }))}
            />
            <span>多 Vibe 强度总和超 1.0 时自动归一化</span>
          </label>
        )}

        {recipe.vibes.length > 0 && (
          <div className="conditioning-list">
            {recipe.vibes.map((vibe, idx) => {
              const cached = vibe.encodings.some(
                (e) => e.model === eff.effectiveModel && e.encoding.trim().length > 0,
              )
              return (
                <div
                  key={vibe.id || idx}
                  className={`conditioning-card ${!vibe.enabled || eff.vibesSuspended ? 'muted-card' : ''}`}
                >
                  <div className="cond-card-top">
                    {vibe.thumbnail && (
                      <img src={vibe.thumbnail} alt={vibe.name} className="cond-thumb" />
                    )}
                    <div className="cond-meta">
                      <label className="checkbox-row">
                        <input
                          type="checkbox"
                          aria-label={`启用 Vibe ${vibe.name}`}
                          checked={vibe.enabled}
                          onChange={(e) => updateVibe(idx, { enabled: e.target.checked })}
                        />
                        <strong>{vibe.name}</strong>
                      </label>
                      <span className={`status-tag ${cached ? 'mint' : 'gold'}`}>
                        {cached ? 'SHA-256 已缓存 · 0 Anlas' : '首次编码 +2 Anlas'}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="icon-btn-sm danger-icon"
                      aria-label={`移除 Vibe ${vibe.name}`}
                      onClick={() => removeVibe(idx)}
                    >
                      <Trash2 />
                    </button>
                  </div>

                  <div className="slider-field">
                    <div className="field-row-header">
                      <span>参考强度 Strength</span>
                      <span className="mono-readout">{vibe.strength.toFixed(2)}</span>
                    </div>
                    <input
                      type="range"
                      aria-label={`Vibe 强度 ${vibe.name}`}
                      min={0.01}
                      max={1}
                      step={0.01}
                      value={vibe.strength}
                      onChange={(e) => updateVibe(idx, { strength: Number(e.target.value) })}
                    />
                  </div>

                  <div className="slider-field">
                    <div className="field-row-header">
                      <span>信息提取率 Info Extracted</span>
                      <span className="mono-readout">{vibe.informationExtracted.toFixed(2)}</span>
                    </div>
                    <input
                      type="range"
                      aria-label={`Vibe 信息提取率 ${vibe.name}`}
                      min={0.01}
                      max={1}
                      step={0.01}
                      disabled={vibe.imageBase64 === null}
                      value={vibe.informationExtracted}
                      onChange={(e) => updateVibe(idx, {
                        informationExtracted: Number(e.target.value),
                      })}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* 6. Modular Library */}
      <LibraryPanel
        recipe={recipe}
        library={library}
        onToggleSnippetId={(id) => onChangeRecipe((prev) => ({
          ...prev,
          snippetIds: prev.snippetIds.includes(id)
            ? prev.snippetIds.filter((s) => s !== id)
            : [...prev.snippetIds, id],
        }))}
        onInsertPromptToken={onInsertPromptToken}
        onApplyPreset={onApplyPreset}
        onApplyCharacterCard={onApplyCharacterCard}
      />

      {/* 7. Persistent Archive Directory Strip */}
      <section className="panel-section archive-strip" aria-label="本地 PNG 归档目录">
        <div className="archive-strip-row">
          <span className="folder-tile-sm"><FolderOpen /></span>
          <div className="archive-strip-info">
            <span className="archive-strip-title">PNG 归档目录</span>
            <p title={settings.archiveDir}>
              {settings.archiveDir || '尚未选择本地文件夹'}
            </p>
          </div>
          <button
            type="button"
            className="text-button"
            disabled={busy}
            onClick={onChooseDirectory}
          >
            {settings.archiveDir ? '更改目录' : '选择目录'}
          </button>
        </div>
      </section>
    </aside>
  )
}
