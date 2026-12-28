import { useLayoutEffect, useRef, type ChangeEvent } from 'react'
import { AlertTriangle, Download, FileUp, ImagePlus, Palette, Sparkles, Trash2, Upload } from 'lucide-react'
import { imagePreviewUrl } from '../lib/useBaseImage'
import { billedDimensions } from '../lib/billing'
import { VIBE_FILES } from '../lib/importRecipe'
import { usableEncoding } from '../lib/previewPricing'
import { fileToDataUrl, MAX_REFERENCES } from '../lib/recipe'
import type { PreciseReference, PreciseRefType, VibeItem } from '../types/domain'
import type { LeftInspectorProps, ParameterControls } from './LeftInspector'
import { ParameterSlider } from './ParameterSlider'

type ReferenceProps = ParameterControls & Pick<LeftInspectorProps,
  'library' | 'onReferencesReading' | 'onUploadBase' | 'onPrepareVibeFromImage' | 'onImportVibeFile' | 'onExportVibes'>

const IMAGE_FILES = 'image/png,image/jpeg,image/webp'

export function ReferenceSettings({
  recipe, restoreRevision, library, onChangeRecipe, eff, invalidSamples,
  onUploadBase, onReferencesReading, onPrepareVibeFromImage, onImportVibeFile, onExportVibes,
}: ReferenceProps) {
  const { width, height } = billedDimensions(recipe)
  const referenceLimit = recipe.preciseReferences.length >= MAX_REFERENCES
  const vibeLimit = recipe.vibes.length >= MAX_REFERENCES
  const overflowVibes = Math.max(0, eff.activeVibeCount - 4)
  const referenceReads = useRef<{ revision: number; pending: number; tail: Promise<void> } | null>(null)

  useLayoutEffect(() => {
    if (referenceReads.current && referenceReads.current.revision !== restoreRevision.current) {
      referenceReads.current = null
      onReferencesReading(false)
    }
  })
  useLayoutEffect(() => () => {
    referenceReads.current = null
    onReferencesReading(false)
  }, [onReferencesReading])

  function handleImg2ImgUpload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (file) void onUploadBase(file)
  }

  function handleReferenceUpload(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? [])
    e.target.value = ''
    if (files.length === 0) return
    // Read concurrently but append whole batches in selection order. A new
    // recipe must never wait for (or receive) a previous recipe's files.
    const revision = restoreRevision.current
    if (referenceReads.current?.revision !== revision) {
      referenceReads.current = { revision, pending: 0, tail: Promise.resolve() }
    }
    const queue = referenceReads.current
    queue.pending++
    onReferencesReading(true)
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
    }).finally(() => {
      queue.pending--
      if (queue === referenceReads.current && queue.pending === 0) onReferencesReading(false)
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

  return (
    <>
      <section className="panel-section parameter-section" id="studio-references" tabIndex={-1}>
        <div className="section-header">
          <h3><ImagePlus /> 底图重绘</h3>
          <span className="parameter-caption">Img2Img</span>
        </div>
        {!recipe.img2img ? (
          <label className="parameter-upload">
            <Upload /> 选择重绘底图
            <input
              type="file"
              accept={IMAGE_FILES}
              aria-label="上传 Img2Img 底图"
              onChange={handleImg2ImgUpload}
            />
          </label>
        ) : (
          <div className="conditioning-card">
            <div className="reference-row">
              <div className="reference-info">
                <strong>已载入重绘底图</strong>
                <span className="parameter-caption">适配 {width}×{height}</span>
              </div>
              <label className="parameter-upload replace-base">
                <Upload /> 更换底图
                <input type="file" accept={IMAGE_FILES} aria-label="更换底图"
                  onChange={handleImg2ImgUpload} />
              </label>
            </div>
            <p className="parameter-caption">在画布上方查看或移除底图。<strong className="parameter-paid">重绘按付费预估。</strong></p>
            <ParameterSlider
              id="img2img-strength"
              label="重绘幅度 Strength"
              value={recipe.img2img.strength}
              min={0.01} max={0.99} step={0.01}
              onChange={(strength) => onChangeRecipe((prev) => (
                prev.img2img ? { ...prev, img2img: { ...prev.img2img, strength } } : prev
              ))}
            />
            <ParameterSlider
              id="img2img-noise"
              label="附加噪声 Noise"
              value={recipe.img2img.noise}
              min={0} max={0.99} step={0.01}
              onChange={(noise) => onChangeRecipe((prev) => (
                prev.img2img ? { ...prev, img2img: { ...prev.img2img, noise } } : prev
              ))}
            />
          </div>
        )}
      </section>
      <section className="panel-section parameter-section" aria-label="精准参考">
        <div className="section-header">
          <h3><Sparkles /> 精准参考</h3>
          <span className="parameter-caption">{recipe.preciseReferences.length} / {MAX_REFERENCES} 张</span>
        </div>
        <p className="parameter-caption">
          每张输出图，每个启用的参考 <b className="parameter-paid">+5 Anlas</b>
          {!invalidSamples && eff.activeReferenceCount > 0 && (
            <strong className="parameter-paid">
              已启用 {eff.activeReferenceCount} 个，每次 +{eff.activeReferenceCount * recipe.nSamples * 5} Anlas
            </strong>
          )}
        </p>
        <label className={`parameter-upload${referenceLimit ? ' at-limit' : ''}`}>
          <Upload /> {referenceLimit ? `已满，仅保留前 ${MAX_REFERENCES} 张` : '添加精准参考图，可多选'}
          <input
            type="file"
            multiple
            disabled={referenceLimit}
            accept={IMAGE_FILES}
            aria-label="上传精准参考图"
            onChange={handleReferenceUpload}
          />
        </label>

        {recipe.preciseReferences.map((ref, idx) => (
          <div key={idx} className={`conditioning-card${ref.enabled ? '' : ' is-inactive'}`}>
            <div className="reference-row">
              <img src={imagePreviewUrl(ref.imageBase64)} alt={`精准参考 ${idx + 1}`} />
              <div className="reference-info">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    aria-label={`启用精准参考 ${idx + 1}`}
                    checked={ref.enabled}
                    onChange={(e) => updateReference(idx, { enabled: e.target.checked })}
                  />
                  <strong>参考图 {idx + 1}</strong>
                </label>
                <span className="parameter-caption">
                  {ref.enabled ? eff.effectiveV5 ? 'V5 · 居中裁剪' : 'V4.5 · 等比适配' : '已停用'}
                </span>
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
            {!eff.effectiveV5 && ref.kind === 'outfit' && (
              <p className="parameter-caption">V4.5 按角色外貌处理服装参考。</p>
            )}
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
            <ParameterSlider
              id={`reference-strength-${idx}`}
              label="参考强度 Strength"
              name={`精准参考强度 ${idx + 1}`}
              value={ref.strength}
              min={0.05} max={1.5} step={0.05}
              onChange={(strength) => updateReference(idx, { strength })}
            />
            {!eff.effectiveV5 ? (
              <ParameterSlider
                id={`reference-fidelity-${idx}`}
                label="保真度 Fidelity"
                name={`精准参考保真度 ${idx + 1}`}
                value={ref.fidelity}
                min={0} max={1} step={0.05}
                onChange={(fidelity) => updateReference(idx, { fidelity })}
              />
            ) : (
              <p className="parameter-caption">V5 保真度固定为 1.0</p>
            )}
          </div>
        ))}
      </section>
      <section className="panel-section parameter-section" aria-label="Vibe 氛围迁移">
        <div className="section-header">
          <h3><Palette /> Vibe 氛围迁移</h3>
          <span className="parameter-caption">{recipe.vibes.length} / {MAX_REFERENCES} 个</span>
        </div>
        {eff.activeReferenceCount > 0 ? (
          <div className="inline-banner amber" role="status">
            <AlertTriangle />
            <span>Vibe 已自动挂起 (启用精准参考时暂停发送)</span>
          </div>
        ) : eff.effectiveV5 ? (
          <p className="parameter-caption">仅适用于 V4.5。切回 V4.5 后恢复已启用的 Vibe。</p>
        ) : (
          <p className="parameter-caption">
            新编码每个 <b className="parameter-paid">+2 Anlas</b>，同批相同编码只计一次。
            第 5 个起，每个每张输出图 <b className="parameter-paid">+2 Anlas</b>。
            {!invalidSamples && overflowVibes > 0 && (
              <strong className="parameter-paid">
                已启用 {eff.activeVibeCount} 个，每次额外 +{overflowVibes * recipe.nSamples * 2} Anlas
              </strong>
            )}
          </p>
        )}
        {!vibeLimit ? (
          <div className="vibe-actions">
            <label className="parameter-upload">
              <Upload /> 从图片创建
              <input
                type="file"
                accept={IMAGE_FILES}
                aria-label="上传图片提取 Vibe"
                onChange={(e) => void handleVibeImageInput(e)}
              />
            </label>
            <label className="parameter-upload" title="从 Vibe 文件、包或 PNG 卡中仅提取 Vibe，保留当前生成参数">
              <FileUp /> 仅导入 Vibe
              <input
                type="file"
                accept={VIBE_FILES}
                aria-label="导入 Vibe 文件"
                onChange={(e) => void handleVibeFileInput(e)}
              />
            </label>
          </div>
        ) : <p className="parameter-caption">已达上限，请先移除一个 Vibe。</p>}

        {recipe.vibes.length > 0 && (
          <button
            type="button"
            className="chip-btn"
            title="只导出已有编码，不会发送新的付费请求。"
            onClick={() => void onExportVibes(false)}
          >
            <Download /> 导出 Vibe 包（仅向量）
          </button>
        )}
        {recipe.vibes.some((v) => v.imageBase64 || v.mask || v.thumbnail) && (
          <details className="vibe-backup">
            <summary>私用备份（含参考素材）</summary>
            <p className="subtle-note">包含原图、缩略图和遮罩，请勿公开分享。未编码的素材也能备份，不产生费用。</p>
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
              onChange={(e) => {
                const normalizeReferenceStrengthMultiple = e.target.checked
                onChangeRecipe((prev) => ({ ...prev, normalizeReferenceStrengthMultiple }))
              }}
            />
            <span>多 Vibe 强度总和超 1.0 时自动归一化</span>
          </label>
        )}
        {recipe.vibes.map((vibe, idx) => {
          // A matching model alone cannot establish a cache hit for an image
          // source. Parameters, masks and the native cache also affect it.
          const active = vibe.enabled && !eff.vibesSuspended
          const vector = active && !vibe.imageBase64
            && vibe.encodings.some((entry) => usableEncoding(entry, eff.effectiveModel))
          return (
            <div key={`${idx}:${vibe.id}`} className={`conditioning-card${active ? '' : ' is-inactive'}`}>
              <div className="reference-row">
                {vibe.thumbnail && <img src={vibe.thumbnail} alt={vibe.name} />}
                <div className="reference-info">
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      aria-label={`启用 Vibe ${vibe.name}`}
                      checked={vibe.enabled}
                      onChange={(e) => updateVibe(idx, { enabled: e.target.checked })}
                    />
                    <strong>{vibe.name}</strong>
                  </label>
                  {!active ? (
                    <span className="parameter-caption">{vibe.enabled ? '已挂起，不计费' : '已停用'}</span>
                  ) : vibe.imageBase64 ? (
                    <span className="parameter-caption">编码费以本次预估为准</span>
                  ) : vector ? (
                    <span className="parameter-caption">已有本模型向量</span>
                  ) : (
                    <span className="parameter-error">缺少本模型向量，请更换模型或提供原图</span>
                  )}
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
              <ParameterSlider
                id={`vibe-strength-${idx}`}
                label="参考强度 Strength"
                name={`Vibe 强度 ${vibe.name}`}
                value={vibe.strength}
                min={0.01} max={1} step={0.01}
                onChange={(strength) => updateVibe(idx, { strength })}
              />
              <ParameterSlider
                id={`vibe-info-${idx}`}
                label="信息提取率"
                name={`Vibe 信息提取率 ${vibe.name}`}
                value={vibe.informationExtracted}
                min={0.01} max={1} step={0.01}
                disabled={!vibe.imageBase64}
                onChange={(informationExtracted) => updateVibe(idx, { informationExtracted })}
              />
            </div>
          )
        })}
      </section>
    </>
  )
}
