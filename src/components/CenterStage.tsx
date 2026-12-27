import {
  Check,
  CheckCircle2,
  Coins,
  Grid,
  ImagePlus,
  KeyRound,
  Lock,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Star,
  X,
} from 'lucide-react'
import type {
  AccountState,
  ArchiveDetails,
  ArchiveEntry,
  CostEstimate,
  DenoisingFrame,
  GenerationRecipe,
  TokenStatus,
} from '../types/domain'
import { computeEffectiveState, modelDisplayName } from '../lib/recipe'

import type { ReverseImportSelection } from '../lib/importRecipe'

export interface ReverseImportNotice {
  title: string
  source: string
  warnings: string[]
  selection?: ReverseImportSelection
}

interface CenterStageProps {
  recipe: GenerationRecipe
  account: AccountState | null
  token: TokenStatus
  previewMode: boolean
  busy: boolean
  runningCount: number
  liveFrame: DenoisingFrame | null
  activeImage: ArchiveEntry | null
  activeImageUrl: string | null
  archived?: ArchiveDetails
  archiveError?: string
  recentImages: ArchiveEntry[]
  imageUrls: Record<string, string>
  costEstimate: CostEstimate | null
  estimateError: string
  batchCount: number
  importNotice: ReverseImportNotice | null
  libraryNotice: string
  onToggleImportSelection?: (field: keyof ReverseImportSelection) => void
  onDismissImportNotice: () => void
  onSelectRecentImage: (img: ArchiveEntry) => void
  onToggleStar: (img: ArchiveEntry) => void
  onLockSeed: (seed: number) => void
  onSetAsImg2Img: (dataUrl: string) => void
  onLoadRecipeFromImage: (img: ArchiveEntry) => void
  onChangeBatchCount: (count: number) => void
  onEnqueueGeneration: () => void
  onOpenXyModal: () => void
  onOpenSettings: () => void
  onRefreshAccount: () => void
}

export function CenterStage({
  recipe,
  account,
  token,
  previewMode,
  busy,
  runningCount,
  liveFrame,
  activeImage,
  activeImageUrl,
  archived,
  archiveError,
  recentImages,
  imageUrls,
  costEstimate,
  estimateError,
  batchCount,
  importNotice,
  libraryNotice,
  onToggleImportSelection,
  onDismissImportNotice,
  onSelectRecentImage,
  onToggleStar,
  onLockSeed,
  onSetAsImg2Img,
  onLoadRecipeFromImage,
  onChangeBatchCount,
  onEnqueueGeneration,
  onOpenXyModal,
  onOpenSettings,
  onRefreshAccount,
}: CenterStageProps) {
  const eff = computeEffectiveState(recipe)
  const batchTotalAnlas = costEstimate?.totalAnlas
  const lineItemTooltip = costEstimate?.lineItems
    .map((item) => `${item.label}: ${item.quantity} × ${item.unitAnlas} = ${item.totalAnlas} Anlas`)
    .join(' | ')

  const isStreaming = liveFrame !== null && (runningCount > 0 || liveFrame.step < liveFrame.totalSteps)
  const liveFrameSrc = liveFrame
    ? liveFrame.imageBase64.startsWith('data:')
      ? liveFrame.imageBase64
      : `data:image/png;base64,${liveFrame.imageBase64}`
    : null

  return (
    <section className="center-stage" aria-label="实时画布与生成控制">
      {/* Reverse Import / Vibe Import Dismissible Banner */}
      {importNotice && (
        <div className="reverse-import-banner" role="status">
          <div className="reverse-import-text">
            <CheckCircle2 />
            <div>
              <strong>{importNotice.title}</strong>
              <span className="import-source-badge" title={importNotice.source}>来源: {importNotice.source}</span>
              {importNotice.warnings.length > 0 && (
                <p className="import-warnings">提示: {importNotice.warnings.join(' · ')}</p>
              )}
              {importNotice.selection && onToggleImportSelection && (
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

      {archiveError && <div className="inline-banner amber" role="alert">归档预览：{archiveError}</div>}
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
        ) : activeImage && activeImageUrl ? (
          <div className="artwork-stage">
            <div className="stage-artwork-wrap">
              <img
                src={activeImageUrl}
                alt={activeImage.resolved.prompt || archived?.prompt || '生成作品'}
                className="stage-image"
              />
            </div>

            <div className="artwork-overlay-bar">
              <div className="artwork-meta-pills">
                <span className="meta-pill">{modelDisplayName(activeImage.model)}</span>
                <span className="meta-pill mono-token">Seed {activeImage.seed}</span>
                <span className="meta-pill mono-token">{activeImage.width}×{activeImage.height}</span>
                {archived && <span className="meta-pill mono-token">{archived.steps} steps</span>}
                {archived && <span className="meta-pill mono-token">{archived.sampler}</span>}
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
                  onClick={() => onLockSeed(activeImage.seed)}
                >
                  <Lock /> 锁定此 Seed
                </button>
                <button
                  type="button"
                  className="chip-btn"
                  onClick={() => onSetAsImg2Img(activeImageUrl)}
                >
                  <ImagePlus /> 设为 Img2Img 底图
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
        ) : (
          <div className="empty-stage">
            <div
              className="aspect-guide-frame"
              style={{
                aspectRatio: `${recipe.width} / ${recipe.height}`,
              }}
            >
              <div className="empty-stage-content">
                <span className="frame-spec-pill mono-token">
                  {modelDisplayName(eff.effectiveModel)} · {recipe.width} × {recipe.height} · {eff.effectiveSteps} Steps
                </span>
                <h2>{account ? '工作台已就绪' : '连接 NovelAI 开始创作'}</h2>
                <p>
                  {account
                    ? '在右侧输入中英双语标签并点击下方「生成 / 加入队列」，或直接将任意 NovelAI PNG / .naiv4vibe 拖入窗口逆向还原完整配方。'
                    : token.hasToken
                      ? previewMode
                        ? '已模拟保存令牌。可在右侧编辑双语配方、测试标签权重快捷键与生成队列。'
                        : '持久令牌已就绪，点击刷新验证账户余额与 V5 可用电量。'
                      : '添加 NovelAI 持久 API 令牌（pst-…）以启用 1:1 V5 / V4.5 流式生成与实时余额核验。'}
                </p>
                <div className="empty-stage-cta">
                  {account ? (
                    <button
                      type="button"
                      className="outline"
                      onClick={onRefreshAccount}
                      disabled={busy}
                    >
                      <RefreshCw /> 刷新账户
                    </button>
                  ) : (
                    <button type="button" className="outline" onClick={onOpenSettings}>
                      <KeyRound /> {token.hasToken ? '管理令牌' : '添加 API 令牌'}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Recent Outputs Filmstrip */}
        {recentImages.length > 0 && (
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

      {/* Primary Generation Action Bar */}
      <div className="generation-action-bar" aria-label="生成触发栏">
        <div
          className={`cost-badge ${batchTotalAnlas === 0 ? 'free' : 'paid'}`}
          title={estimateError || lineItemTooltip || '当前配方实时 Anlas 预估'}
          aria-live="polite"
        >
          <Coins />
          {batchTotalAnlas === undefined ? (
            <span>{estimateError ? '预估失败' : '正在预估…'}</span>
          ) : batchTotalAnlas === 0 ? (
            <span>0 Anlas · Opus 免费</span>
          ) : (
            <span>预计消耗 <b>{batchTotalAnlas}</b> Anlas</span>
          )}
        </div>

        <div className="action-bar-controls">
          <label className="batch-select-wrap">
            <span>批次</span>
            <select
              aria-label="批量生成次数"
              value={batchCount}
              onChange={(e) => onChangeBatchCount(Number(e.target.value))}
            >
              {[1, 2, 3, 4, 5, 8, 10, 15, 20].map((n) => (
                <option key={n} value={n}>×{n}</option>
              ))}
            </select>
          </label>

          <button
            type="button"
            className="outline"
            onClick={onOpenXyModal}
          >
            <Grid /> XY 变量矩阵
          </button>

          <button
            type="button"
            className="primary generate-trigger"
            disabled={busy || !costEstimate}
            onClick={onEnqueueGeneration}
          >
            <Play /> 生成 / 加入队列
          </button>
        </div>
      </div>
    </section>
  )
}
