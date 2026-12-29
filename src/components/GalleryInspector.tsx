import { useEffect, useMemo, useState } from 'react'
import { ArchiveRestore, Check, Download, ImageOff, ImagePlus, Maximize2, RefreshCw, RotateCcw, Trash2, WandSparkles } from 'lucide-react'
import { errorMessage, type StudioIpc } from '../lib/ipc'
import { modelDisplayName, SAMPLER_OPTIONS } from '../lib/recipe'
import type { Inspection } from '../lib/useArchiveMedia'
import type { ArchiveEntry } from '../types/domain'
import { GalleryDeleteDialog } from './GalleryDialogs'
import { OutfitSnapshot } from './OutfitSnapshot'

interface GalleryInspectorProps {
  client: StudioIpc
  image: ArchiveEntry
  inspection?: Inspection
  disabled: boolean
  loading: boolean
  onRetry: () => void
  onExpand: () => void
  onDelete: (deleteFile: boolean) => void
  onRestore: () => void
  onRetouch?: (image: ArchiveEntry) => void
  onUseBase?: (dataUrl: string) => void
  baseImageUrl?: string
}

export function GalleryInspector({
  client, image, inspection, disabled, loading, onRetry, onExpand, onDelete, onRestore, onRetouch, onUseBase, baseImageUrl,
}: GalleryInspectorProps) {
  const [resolved, setResolved] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [exportResult, setExportResult] = useState<{ error?: string } | null>(null)
  const [decoded, setDecoded] = useState<{ url: string; ok: boolean } | null>(null)
  const url = inspection?.url
  const previewFailed = Boolean(url && decoded?.url === url && !decoded.ok)
  const originalReady = Boolean(url && decoded?.url === url && decoded.ok)
  const alreadyBase = useMemo(() => {
    if (!url || !baseImageUrl) return false
    if (url === baseImageUrl) return true
    // Older recipes can store raw Base64. Avoid copying a full PNG to compare it.
    const prefix = 'data:image/png;base64,'
    return url.length === prefix.length + baseImageUrl.length && url.startsWith(prefix) && url.endsWith(baseImageUrl)
  }, [url, baseImageUrl])
  const usableBase = originalReady && !inspection?.error && !disabled && !loading && !exporting && !alreadyBase
  const details = inspection?.details
  // Empty authored prompts are meaningful. The resolved version can contain
  // preset text and wildcard values that the user never typed.
  const text = !details || resolved ? image.resolved : details
  const medium = image.model === 'nai-diffusion-5-full-medium'
  const sampler = SAMPLER_OPTIONS.find((option) => option.value === details?.sampler)?.label ?? details?.sampler
  const filename = image.path.split(/[/\\]/).at(-1)
  useEffect(() => {
    if (loading || disabled) setDeleteOpen(false)
  }, [loading, disabled])

  async function saveCopy() {
    setExporting(true)
    setExportResult(null)
    try {
      if (await client.saveArchivedVibePng(image.id)) setExportResult({})
    } catch (err) {
      setExportResult({ error: errorMessage(err) })
    } finally {
      setExporting(false)
    }
  }

  return (
    <aside className="gallery-inspector" aria-label="作品配方详情">
      <div className="gallery-inspector-scroll">
        <div className="gallery-inspector-title">
          <h2>作品详情</h2>
          <span title={image.path}>{filename}</span>
          {onRetouch && (
            <button type="button" className="chip-btn canvas-retouch" aria-haspopup="dialog"
              disabled={disabled || loading || exporting}
              data-help="以这张作品为起点打开微调工作台，原图会保留。"
              onClick={() => onRetouch(image)}><WandSparkles /> 微调</button>
          )}
        </div>
        {url && !previewFailed ? (
          <button type="button" className="gallery-preview" onClick={onExpand} disabled={disabled}
            aria-label="放大预览" title="放大预览">
            <img src={url} alt={image.resolved.prompt || '作品详情'}
              onLoad={() => setDecoded({ url, ok: true })} onError={() => setDecoded({ url, ok: false })} />
            <span><Maximize2 /></span>
          </button>
        ) : (
          <div className="gallery-preview">
            {inspection?.error || previewFailed ? <ImageOff /> : <span role="status">正在读取原图…</span>}
          </div>
        )}

        {(inspection?.error || previewFailed) && (
          <div className="gallery-preview-error">
            <p role="alert">{inspection?.error || '原图无法显示。'}</p>
            <button type="button" className="outline sm" disabled={disabled}
              onClick={() => { setDecoded(null); onRetry() }}><RefreshCw /> 重试预览</button>
          </div>
        )}

        <dl className="gallery-metadata">
          <div><dt>模型</dt><dd>{modelDisplayName(image.model)}</dd></div>
          <div><dt>Seed</dt><dd className="mono-token">{image.seed}</dd></div>
          <div><dt>尺寸</dt><dd>{image.width} × {image.height}</dd></div>
          <div><dt>采样</dt><dd>{details ? `${details.steps} 步 · CFG ${details.scale}` : '—'}</dd></div>
          <div><dt>采样器</dt><dd>{sampler ?? '—'}</dd></div>
          <div><dt>归档时间</dt><dd>{new Date(image.createdAt * 1000).toLocaleString('zh-CN', {
            dateStyle: 'short', timeStyle: 'short', hour12: false,
          })}</dd></div>
        </dl>

        {details ? (
          <div className="gallery-prompt-switch" role="group" aria-label="提示词版本">
            <button type="button" aria-pressed={!resolved} onClick={() => setResolved(false)}>原始配方</button>
            <button type="button" aria-pressed={resolved} onClick={() => setResolved(true)}>展开后</button>
          </div>
        ) : <h3>展开后的提示词</h3>}

        <div className="gallery-prompt">
          <h3>正向提示词</h3>
          <pre>{text.prompt || '未填写'}</pre>
        </div>

        {text.negativePrompt && (
          <div className="gallery-prompt">
            <h3>反向提示词{medium && details && !resolved && '（Medium 暂停）'}</h3>
            <pre>{text.negativePrompt}</pre>
          </div>
        )}

        {text.characters.length > 0 && (
          <div className="gallery-prompt">
            <h3>多角色提示词 ({text.characters.length})</h3>
            <ul className="gallery-character-list">
              {text.characters.map((ch, i) => (
                <li key={i}>
                  <strong>
                    #{i + 1} · {ch.position ? `(${ch.position.x.toFixed(2)}, ${ch.position.y.toFixed(2)})` : '自动定位'}
                    {!ch.enabled && ' · 已停用'}
                  </strong>
                  {ch.prompt && <p>{ch.prompt}</p>}
                  {ch.uc && <p className="subtle-note">反向{medium ? '（Medium 暂停）' : ''}：{ch.uc}</p>}
                  {ch.outfit && <OutfitSnapshot outfit={ch.outfit} index={i} medium={medium} />}
                </li>
              ))}
            </ul>
          </div>
        )}

        {!client.preview && details?.canExportVibe && (
          <div className="gallery-export">
            <button type="button" className="outline full-width" disabled={disabled || exporting || !url || previewFailed}
              onClick={() => void saveCopy()}>
              <Download /> 导出含 Vibe 向量的 PNG 副本
            </button>
            <p>副本保留提示词等原有元数据，仅追加可复用向量，不附加参考原图或遮罩。分享前请确认内容。</p>
            {exportResult && (exportResult.error
              ? <p role="alert">导出失败：{exportResult.error}</p>
              : <p role="status">已保存 PNG 副本</p>)}
          </div>
        )}
      </div>

      <div className="gallery-inspector-actions">
        <button type="button" className="primary" disabled={disabled || exporting} onClick={onRestore}
          aria-label="回填配方至工作台" title="用作品的完整配方替换当前工作台参数">
          <RotateCcw /> 回填配方
        </button>
        {onUseBase && (
          <button type="button" className="outline gallery-use-base" disabled={!usableBase}
            data-current={alreadyBase}
            title={alreadyBase ? '正在使用这张原图作为重绘底图'
              : previewFailed || inspection?.error ? '原图读取失败，请重试预览'
                : !originalReady || loading ? '正在读取原图…' : '只设置重绘底图，保留当前提示词和采样参数'}
            onClick={() => { if (usableBase && url) onUseBase(url) }}>
            {alreadyBase ? <><Check /> 已用作底图</> : <><ImagePlus /> 设为底图</>}
          </button>
        )}
        {image.isRetouch ? (
          <button type="button" className="outline" disabled={disabled || exporting || loading}
            aria-label="移回微调历史" data-help="从主图库移回微调历史，保留文件和收藏状态。"
            onClick={() => onDelete(false)}><ArchiveRestore /></button>
        ) : (
          <button type="button" className="outline danger-text" disabled={disabled || exporting || loading}
            aria-label="删除记录" title="删除记录"
            onClick={() => setDeleteOpen(true)}><Trash2 /></button>
        )}
      </div>
      {deleteOpen && !disabled && !loading && (
        <GalleryDeleteDialog image={image} preview={client.preview}
          canDeleteFile={originalReady}
          onClose={() => setDeleteOpen(false)}
          onDelete={(deleteFile) => { setDeleteOpen(false); onDelete(deleteFile) }} />
      )}
    </aside>
  )
}
