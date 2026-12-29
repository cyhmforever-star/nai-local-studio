import { useEffect, useState } from 'react'
import {
  Check, CheckCircle2, Expand, ImagePlus, Lock, RefreshCw, RotateCcw, Scan, Sparkles, Star, WandSparkles, X,
} from 'lucide-react'
import type { ArchiveEntry, DenoisingFrame, TokenStatus } from '../types/domain'
import { computeEffectiveState, modelDisplayName, SAMPLER_OPTIONS } from '../lib/recipe'
import { billedDimensions } from '../lib/billing'
import type { Inspection } from '../lib/useArchiveMedia'
import type { ReverseImportSelection } from '../lib/importRecipe'
import type { BaseImageControls } from '../lib/useBaseImage'
import { BaseImageBar } from './BaseImageBar'
import { CanvasGuide } from './CanvasGuide'
import { GalleryViewer } from './GalleryDialogs'
import { GenerationBar, type GenerationBarProps } from './GenerationBar'

export interface ReverseImportNotice {
  title: string
  source: string
  warnings: string[]
  selection?: ReverseImportSelection
}

interface CenterStageProps extends GenerationBarProps {
  token: TokenStatus
  previewMode: boolean
  runningCount: number
  liveFrame: DenoisingFrame | null
  activeImage: ArchiveEntry | null
  inspection?: Inspection
  recentImages: ArchiveEntry[]
  imageUrls: Record<string, string>
  importNotice: ReverseImportNotice | null
  libraryNotice: string
  onToggleImportSelection: (field: keyof ReverseImportSelection) => void
  onDismissImportNotice: () => void
  onSelectRecentImage: (img: ArchiveEntry) => void
  onRetryImage: (img: ArchiveEntry) => void
  onToggleStar: (img: ArchiveEntry) => void
  onLockSeed: (seed: number) => void
  baseImage: BaseImageControls
  onRetouch: (img: ArchiveEntry) => void
  onLoadRecipeFromImage: (img: ArchiveEntry) => void
  onExample: () => void
}

export function CenterStage(props: CenterStageProps) {
  const {
    recipe, account, token, previewMode, runningCount, liveFrame, activeImage, inspection,
    recentImages, imageUrls, importNotice, libraryNotice, onToggleImportSelection, onDismissImportNotice,
    onSelectRecentImage, onRetryImage, onToggleStar, onLockSeed, baseImage, onLoadRecipeFromImage, onExample,
  } = props
  const { url: activeImageUrl, details: archived, error: archiveError } = inspection ?? {}
  const [viewerId, setViewerId] = useState<string | null>(null)
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const eff = computeEffectiveState(recipe)
  const { width, height } = billedDimensions(recipe)
  const selectedIndex = recentImages.findIndex((entry) => entry.id === activeImage?.id)
  useEffect(() => {
    if (viewerId && viewerId !== activeImage?.id) setViewerId(null)
  }, [viewerId, activeImage?.id])
  function retry(img: ArchiveEntry) {
    setFailedUrl(null)
    onRetryImage(img)
  }

  const isStreaming = liveFrame !== null && (runningCount > 0 || liveFrame.step < liveFrame.totalSteps)
  const liveFrameSrc = liveFrame
    ? liveFrame.imageBase64.startsWith('data:')
      ? liveFrame.imageBase64
      : `data:image/png;base64,${liveFrame.imageBase64}`
    : null

  return (
    <section className="center-stage" aria-label="实时画布与生成控制">
      <div className="canvas-toolbar">
        {activeImage && !isStreaming ? (
          <button type="button" className="chip-btn canvas-retouch" aria-haspopup="dialog"
            data-help="以这张作品为起点打开微调工作台，原图会保留。"
            onClick={() => props.onRetouch(activeImage)}><WandSparkles /> 微调</button>
        ) : <span><Scan /> {baseImage.url && !isStreaming ? '底图预览' : '画布'}</span>}
        <span className="canvas-settings" aria-label="当前生成规格">
          {modelDisplayName(eff.effectiveModel)}<i />{width} × {height}<i />{eff.effectiveSteps} 步
        </span>
      </div>
      <BaseImageBar base={baseImage} width={width} height={height} />
      {importNotice && (
        <div className="reverse-import-banner" role="status">
          <div className="reverse-import-text">
            <CheckCircle2 />
            <div>
              <strong>{importNotice.title}</strong>
              <span className="import-source-badge" title={importNotice.source}>来源 · {importNotice.source}</span>
              {importNotice.warnings.length > 0 && (
                <p className="import-warnings">{importNotice.warnings.join(' · ')}</p>
              )}
              {importNotice.selection && (
                <div className="selective-import-toggles" role="group" aria-label="选择导入字段">
                  {([
                    ['prompts', '提示词'],
                    ['characters', '多角色'],
                    ['settings', '模型与采样'],
                    ['seed', 'Seed'],
                    ['vibes', 'Vibe'],
                  ] as const).map(([field, label]) => (
                    <label key={field} className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={importNotice.selection![field]}
                        onChange={() => onToggleImportSelection(field)}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          </div>
          <button
            type="button"
            className="icon-btn-sm"
            aria-label="关闭导入提示"
            onClick={onDismissImportNotice}
          >
            <X />
          </button>
        </div>
      )}

      {!isStreaming && activeImage && (archiveError || (activeImageUrl && failedUrl === activeImageUrl)) && (
        <div className="inline-banner amber canvas-error" role="alert">
          {archiveError ?? '原图无法显示。'}
          <button type="button" className="chip-btn" onClick={() => retry(activeImage)}><RefreshCw /> 重试预览</button>
        </div>
      )}
      {/* Focal Matte Artwork Viewport */}
      <div className="viewport-shell">
        {libraryNotice && (
          <div className="library-notice" role="status"><Check /><span>{libraryNotice}</span></div>
        )}
        {isStreaming && liveFrame && liveFrameSrc ? (
          <div className="artwork-stage streaming" aria-live="polite">
            <div className="stream-progress-pill">
              <Sparkles />
              <span>实时去噪预览 · Step {liveFrame.step} / {liveFrame.totalSteps}</span>
              <div className="stream-bar-track">
                <div
                  className="stream-bar-fill"
                  style={{
                    width: `${Math.min(100, Math.round((liveFrame.step / Math.max(1, liveFrame.totalSteps)) * 100))}%`,
                  }}
                />
              </div>
            </div>
            <img
              src={liveFrameSrc}
              alt={`去噪预览 Step ${liveFrame.step}/${liveFrame.totalSteps}`}
              className="stage-image"
            />
          </div>
        ) : activeImage && activeImageUrl && failedUrl !== activeImageUrl ? (
          <div className="artwork-stage">
            <button type="button" className="stage-artwork-wrap" title="打开大图" aria-label="查看画布大图"
              onClick={() => setViewerId(activeImage.id)}>
              <img
                src={activeImageUrl}
                alt={activeImage.resolved.prompt || archived?.prompt || '生成作品'}
                className="stage-image"
                onError={() => setFailedUrl(activeImageUrl)}
              />
              <Expand />
            </button>

            <div className="artwork-overlay-bar">
              <div className="artwork-meta-pills">
                <span className="meta-pill">{modelDisplayName(activeImage.model)}</span>
                <span className="meta-pill mono-token">Seed {activeImage.seed}</span>
                <span className="meta-pill mono-token">{activeImage.width}×{activeImage.height}</span>
                {archived && <span className="meta-pill mono-token">{archived.steps} 步</span>}
                {archived && <span className="meta-pill mono-token">{SAMPLER_OPTIONS.find((item) => item.value === archived.sampler)?.label ?? archived.sampler}</span>}
              </div>

              <div className="artwork-quick-actions">
                <button
                  type="button"
                  className={`chip-btn ${activeImage.starred ? 'active' : ''}`}
                  aria-pressed={activeImage.starred}
                  onClick={() => onToggleStar(activeImage)}
                >
                  <Star /> {activeImage.starred ? '已收藏' : '收藏'}
                </button>
                <button
                  type="button"
                  className="chip-btn"
                  aria-pressed={recipe.seed === activeImage.seed}
                  onClick={() => onLockSeed(activeImage.seed)}
                >
                  <Lock /> 锁定此 Seed
                </button>
                <button
                  type="button"
                  className="chip-btn"
                  disabled={baseImage.url === activeImageUrl}
                  onClick={() => baseImage.select(activeImageUrl)}
                >
                  {baseImage.url === activeImageUrl ? <><Check /> 已用作底图</>
                    : <><ImagePlus /> {baseImage.url ? '换用此图作底图' : '设为底图'}</>}
                </button>
                <button
                  type="button"
                  className="chip-btn"
                  onClick={() => onLoadRecipeFromImage(activeImage)}
                >
                  <RotateCcw /> 逆向回填参数
                </button>
              </div>
            </div>
          </div>
        ) : activeImage ? (
          <p className="canvas-placeholder" role="status">
            {archiveError || failedUrl && activeImageUrl === failedUrl ? '暂时无法预览这张作品' : '正在读取作品…'}
          </p>
        ) : baseImage.url ? (
          <div className="base-canvas">
            <img src={baseImage.url} alt="重绘底图画布预览" />
          </div>
        ) : (
          <CanvasGuide recipe={recipe} hasToken={token.hasToken} previewMode={previewMode}
            connected={!!account} onExample={onExample} />
        )}

        {/* Recent Outputs Filmstrip */}
        {recentImages.length > 1 && (
          <div className="filmstrip" role="region" aria-label="近期生成胶片条">
            {recentImages.slice(0, 12).map((img) => {
              const thumb = imageUrls[img.id]
              const selected = activeImage?.id === img.id
              return (
                <button
                  key={img.id}
                  type="button"
                  className={`filmstrip-item ${selected ? 'selected' : ''}`}
                  aria-label={`查看作品 Seed ${img.seed}`}
                  aria-pressed={selected}
                  onClick={() => onSelectRecentImage(img)}
                >
                  {thumb ? (
                    <img src={thumb} alt={`Seed ${img.seed}`} />
                  ) : (
                    <span className="filmstrip-placeholder mono-token">{img.seed}</span>
                  )}
                </button>
              )
            })}
          </div>
        )}
      </div>

      <GenerationBar {...props} />
      {activeImage && viewerId === activeImage.id && (
        <GalleryViewer image={activeImage} inspection={inspection} index={selectedIndex} count={recentImages.length}
          onStep={(delta) => {
            const next = recentImages[selectedIndex + delta]
            if (next) {
              setViewerId(next.id)
              onSelectRecentImage(next)
            }
          }}
          onRetry={() => retry(activeImage)} onClose={() => setViewerId(null)} />
      )}
    </section>
  )
}
