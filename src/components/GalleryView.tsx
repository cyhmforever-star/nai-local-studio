import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Download,
  FolderOpen,
  Grid,
  RefreshCw,
  RotateCcw,
  Search,
  Star,
  Trash2,
  X,
} from 'lucide-react'
import { errorMessage, type StudioIpc } from '../lib/ipc'
import { modelDisplayName } from '../lib/recipe'
import type { Inspection } from '../lib/useArchiveMedia'
import type { ArchiveEntry, ModelId, StudioSettings } from '../types/domain'
import { OutfitSnapshot } from './OutfitSnapshot'

interface GalleryViewProps {
  client: StudioIpc
  settings: StudioSettings
  busy: boolean
  images: ArchiveEntry[]
  thumbnails: Record<string, string>
  inspections: Record<string, Inspection>
  onEnsureThumbnail: (img: ArchiveEntry) => void
  onEnsureImage: (img: ArchiveEntry) => void
  revision: number
  onPageLoaded: (images: ArchiveEntry[]) => void
  onReindexArchive: () => Promise<void>
  onToggleStar: (img: ArchiveEntry) => Promise<void>
  onDeleteImage: (id: string, deleteFile: boolean) => Promise<void>
  onRestoreToWorkbench: (img: ArchiveEntry) => void
  onChooseDirectory: () => void
}

const PAGE_SIZE = 50

function isXyCompositeImage(img: ArchiveEntry): boolean {
  return (
    img.tags.includes('xy-grid')
    || img.resolved.prompt.trim().toLowerCase().startsWith('xy-grid')
  )
}

export function GalleryView({
  client,
  settings,
  busy,
  images,
  thumbnails,
  inspections,
  onEnsureThumbnail,
  onEnsureImage,
  revision,
  onPageLoaded,
  onReindexArchive,
  onToggleStar,
  onDeleteImage,
  onRestoreToWorkbench,
  onChooseDirectory,
}: GalleryViewProps) {
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedTag, setSelectedTag] = useState<string | null>(null)
  const [modelFilter, setModelFilter] = useState<ModelId | ''>('')
  const [starredOnly, setStarredOnly] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null)
  const [page, setPage] = useState(0)
  const [loadedPage, setLoadedPage] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [queryError, setQueryError] = useState('')
  const [exporting, setExporting] = useState(false)
  const [exportResult, setExportResult] = useState<{ id: string; error?: string } | null>(null)
  const gridRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    // Invalidate both the debounce timer and any IPC read already in flight.
    let current = true
    setLoading(true)
    setQueryError('')
    setDeleteTarget(null)
    const timer = window.setTimeout(() => {
      void client.listArchivedImages({
        searchQuery: searchQuery.trim() || null,
        tag: selectedTag,
        model: modelFilter || null,
        starredOnly,
        limit: PAGE_SIZE + 1,
        offset: page * PAGE_SIZE,
      }).then((rows) => {
        if (!current) return
        if (!rows.length && page > 0) {
          setPage(page - 1)
          return
        }
        setLoadedPage(page)
        setHasMore(rows.length > PAGE_SIZE)
        onPageLoaded(rows.slice(0, PAGE_SIZE))
        setLoading(false)
      }).catch((err) => {
        if (!current) return
        setQueryError(errorMessage(err))
        setLoading(false)
        onPageLoaded([])
      })
    }, searchQuery ? 60 : 0)
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [client, searchQuery, selectedTag, modelFilter, starredOnly, page, revision, onPageLoaded])

  useEffect(() => {
    if (gridRef.current) gridRef.current.scrollTop = 0
  }, [loadedPage, searchQuery, selectedTag, modelFilter, starredOnly])

  // Never drain the whole page on a timer. Only visible tiles need a derivative.
  useEffect(() => {
    const grid = gridRef.current
    if (!grid || !images.length) return
    const rows = new Map(images.map((row) => [row.id, row]))
    const nodes = grid.querySelectorAll<HTMLElement>('[data-image-id]')
    const load = (node: Element) => {
      const row = rows.get(node.getAttribute('data-image-id') ?? '')
      if (row) onEnsureThumbnail(row)
    }
    if (typeof IntersectionObserver === 'function') {
      let active = true
      const observer = new IntersectionObserver((entries) => {
        if (!active) return
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          load(entry.target)
          observer.unobserve(entry.target)
        }
      }, { root: grid, rootMargin: '160px' })
      nodes.forEach((node) => observer.observe(node))
      return () => { active = false; observer.disconnect() }
    }
    const visible = () => {
      const bounds = grid.getBoundingClientRect()
      nodes.forEach((node, index) => {
        const rect = node.getBoundingClientRect()
        if (bounds.height ? rect.bottom >= bounds.top && rect.top <= bounds.bottom : index < 12) load(node)
      })
    }
    visible()
    grid.addEventListener('scroll', visible, { passive: true })
    window.addEventListener('resize', visible)
    return () => {
      grid.removeEventListener('scroll', visible)
      window.removeEventListener('resize', visible)
    }
  }, [images, onEnsureThumbnail])

  const inspected = useMemo(
    () => images.find((img) => img.id === selectedId) ?? images[0] ?? null,
    [images, selectedId],
  )

  const inspection = inspected && inspections[inspected.id]
  const details = inspection?.details
  const characters = details?.characters ?? inspected?.resolved.characters ?? []
  const medium = inspected?.model === 'nai-diffusion-5-full-medium'
  useEffect(() => {
    setDeleteTarget(null)
    if (inspected) onEnsureImage(inspected)
  }, [inspected, onEnsureImage])

  async function saveCopy(id: string) {
    setExporting(true)
    setExportResult(null)
    try {
      if (await client.saveArchivedVibePng(id)) setExportResult({ id })
    } catch (err) {
      setExportResult({ id, error: errorMessage(err) })
    } finally {
      setExporting(false)
    }
  }

  const topTags = useMemo(() => {
    const counts = new Map<string, number>()
    for (const img of images) {
      for (const t of img.tags) {
        if (!t || t === 'very aesthetic' || t === 'masterpiece' || t === 'no text') continue
        counts.set(t, (counts.get(t) ?? 0) + 1)
      }
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([tag]) => tag)
  }, [images])

  return (
    <section className="gallery-view" aria-label="本地 PNG 归档图库">
      <header className="gallery-toolbar">
        <div className="gallery-title-group">
          <h1>本地图库</h1>
          <span className="meta-pill mono-token">{images.length} 张 PNG</span>
          <span className="gallery-dir-path" title={settings.archiveDir}>
            {settings.archiveDir || '尚未选择本地归档目录'}
          </span>
        </div>

        <div className="gallery-toolbar-actions">
          <button
            type="button"
            className="outline sm"
            disabled={busy}
            onClick={() => void onReindexArchive()}
          >
            <RefreshCw /> 重新扫描归档目录
          </button>
          <button
            type="button"
            className="outline sm"
            disabled={busy}
            onClick={onChooseDirectory}
          >
            <FolderOpen /> {settings.archiveDir ? '更改归档目录' : '选择归档目录'}
          </button>
        </div>
      </header>

      <div className="gallery-filters-bar">
        <div className="search-input-wrap">
          <Search />
          <input
            aria-label="搜索归档图片"
            placeholder="搜索提示词、标签或 Seed…"
            value={searchQuery}
            onChange={(e) => { setPage(0); setSearchQuery(e.target.value) }}
          />
          {searchQuery && (
            <button
              type="button"
              className="icon-btn-sm"
              aria-label="清空搜索词"
              onClick={() => { setPage(0); setSearchQuery('') }}
            >
              <X />
            </button>
          )}
        </div>

        <select
          aria-label="按模型筛选图库"
          value={modelFilter}
          onChange={(e) => { setPage(0); setModelFilter(e.target.value as ModelId | '') }}
        >
          <option value="">全部模型</option>
          <option value="nai-diffusion-5-full">V5 Full (High)</option>
          <option value="nai-diffusion-5-full-medium">V5 Full (Medium)</option>
          <option value="nai-diffusion-5-curated">V5 Curated</option>
          <option value="nai-diffusion-4-5-full">V4.5 Full</option>
          <option value="nai-diffusion-4-5-curated">V4.5 Curated</option>
        </select>

        <button
          type="button"
          className={`chip-btn ${starredOnly ? 'active' : ''}`}
          aria-pressed={starredOnly}
          onClick={() => { setPage(0); setStarredOnly((v) => !v) }}
        >
          <Star /> 仅看收藏
        </button>
        {(loadedPage > 0 || hasMore) && (
          <nav className="gallery-toolbar-actions" aria-label="图库分页">
            <button type="button" className="chip-btn" disabled={loading || loadedPage === 0}
              onClick={() => setPage(loadedPage - 1)}>上一页</button>
            <span className="mono-token">第 {loadedPage + 1} 页</span>
            <button type="button" className="chip-btn" disabled={loading || !hasMore}
              onClick={() => setPage(loadedPage + 1)}>下一页</button>
          </nav>
        )}
      </div>

      {(topTags.length > 0 || selectedTag) && (
        <div className="gallery-tag-chips" role="group" aria-label="热门标签筛选">
          {selectedTag && (
            <button
              type="button"
              className="chip-btn active"
              onClick={() => { setPage(0); setSelectedTag(null) }}
            >
              标签: {selectedTag} <X />
            </button>
          )}
          {topTags
            .filter((t) => t !== selectedTag)
            .map((tag) => (
              <button
                key={tag}
                type="button"
                className="chip-btn"
                onClick={() => { setPage(0); setSelectedTag(tag) }}
              >
                {tag}
              </button>
            ))}
        </div>
      )}

      {queryError ? (
        <div className="gallery-empty-state" role="alert">读取图库失败：{queryError}</div>
      ) : loading && images.length === 0 ? (
        <div className="gallery-empty-state" role="status">正在读取归档…</div>
      ) : images.length === 0 ? (
        <div className="gallery-empty-state">
          <p>
            {settings.archiveDir
              ? '当前筛选条件下未找到归档 PNG。可点击「重新扫描归档目录」索引现有 NovelAI 原图。'
              : '先选择本地文件夹作为 PNG 原图的开放归档位置，生成的每张作品都会完整保留官方元数据。'}
          </p>
          {!settings.archiveDir && (
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={onChooseDirectory}
            >
              <FolderOpen /> 选择归档目录
            </button>
          )}
        </div>
      ) : (
        <div className="gallery-workspace">
          <div ref={gridRef} className="gallery-grid" role="list" aria-label="归档作品网格">
            {images.map((item) => {
              const src = thumbnails[item.id]
              const active = inspected?.id === item.id
              const xySheet = isXyCompositeImage(item)
              return (
                <article
                  key={item.id}
                  data-image-id={item.id}
                  role="listitem"
                  className={`gallery-card ${active ? 'selected' : ''}`}
                  onClick={() => {
                    setSelectedId(item.id)
                    setDeleteTarget(null)
                  }}
                >
                  <div
                    className="gallery-card-thumb"
                    style={{ aspectRatio: `${item.width} / ${item.height}` }}
                  >
                    {src ? (
                      <img src={src} alt={item.resolved.prompt || `Seed ${item.seed}`} />
                    ) : (
                      <div className="thumb-loading mono-token">PNG · {item.width}×{item.height}</div>
                    )}
                    {xySheet && (
                      <span className="xy-badge">
                        <Grid /> XY 对比矩阵
                      </span>
                    )}
                    <button
                      type="button"
                      className={`gallery-star-btn ${item.starred ? 'starred' : ''}`}
                      aria-label={item.starred ? `取消收藏 ${item.seed}` : `收藏 ${item.seed}`}
                      aria-pressed={item.starred}
                      onClick={(e) => {
                        e.stopPropagation()
                        void onToggleStar(item)
                      }}
                    >
                      <Star />
                    </button>
                  </div>
                  <div className="gallery-card-footer">
                    <span className="meta-pill">{modelDisplayName(item.model)}</span>
                    <span className="mono-readout">{item.seed}</span>
                  </div>
                </article>
              )
            })}
          </div>

          {inspected && (
            <aside className="gallery-inspector" aria-label="作品配方详情">
              <div className="inspector-preview">
                {inspection?.url && (
                  <img
                    src={inspection.url}
                    alt={inspected.resolved.prompt || '作品详情'}
                  />
                )}
              </div>

              {inspection?.error && <p role="alert">预览失败：{inspection.error}</p>}
              <div className="inspector-primary-actions">
                <button
                  type="button"
                  className="primary full-width"
                  onClick={() => onRestoreToWorkbench(inspected)}
                >
                  <RotateCcw /> 一键回填至工作台
                </button>
              </div>

              {!client.preview && details?.canExportVibe && (
                <div className="inspector-block">
                  <button type="button" className="outline full-width" disabled={busy || exporting || !inspection?.url}
                    onClick={() => void saveCopy(inspected.id)}>
                    <Download /> 导出含 Vibe 向量的 PNG 副本
                  </button>
                  <p className="muted-caption">保留原图已有的提示词等元数据。仅追加可复用向量，不附加参考原图或遮罩，分享前请确认。</p>
                  {exportResult?.id === inspected.id && (exportResult.error
                    ? <p role="alert">导出失败：{exportResult.error}</p>
                    : <p role="status">已保存 PNG 副本</p>)}
                </div>
              )}

              <div className="inspector-meta-grid">
                <div>
                  <span className="muted-caption">模型</span>
                  <strong>{modelDisplayName(inspected.model)}</strong>
                </div>
                <div>
                  <span className="muted-caption">Seed</span>
                  <strong className="mono-token">{inspected.seed}</strong>
                </div>
                <div>
                  <span className="muted-caption">尺寸</span>
                  <strong className="mono-token">{inspected.width} × {inspected.height}</strong>
                </div>
                <div>
                  <span className="muted-caption">采样</span>
                  <strong className="mono-token">
                    {details ? `${details.steps} 步 · CFG ${details.scale}` : '—'}
                  </strong>
                </div>
              </div>

              <div className="inspector-block">
                <span className="muted-caption">正向提示词</span>
                <pre className="prompt-readout">
                  {details?.prompt || inspected.resolved.prompt || '(无)'}
                </pre>
              </div>

              {(details?.negativePrompt || inspected.resolved.negativePrompt) && (
                <div className="inspector-block">
                  <span className="muted-caption">反向提示词</span>
                  <pre className="prompt-readout">
                    {details?.negativePrompt || inspected.resolved.negativePrompt}
                  </pre>
                </div>
              )}

              {characters.length > 0 && (
                <div className="inspector-block">
                  <span className="muted-caption">
                    多角色提示词 ({characters.length})
                  </span>
                  <ul className="inspector-char-list">
                    {characters.map((ch, i) => (
                      <li key={i}>
                        <span className="meta-pill mono-token">
                          #{i + 1}{' '}
                          {ch.position ? `(${ch.position.x.toFixed(2)}, ${ch.position.y.toFixed(2)})` : 'AI'}
                          {!ch.enabled && ' · 已停用'}
                        </span>
                        {ch.prompt && <code>{ch.prompt}</code>}
                        {ch.uc && <p className="subtle-note">反向{medium ? '（Medium 暂停）' : ''}：{ch.uc}</p>}
                        {ch.outfit && <OutfitSnapshot outfit={ch.outfit} index={i} medium={medium} />}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="inspector-secondary-actions">
                <button
                  type="button"
                  className={`outline sm ${inspected.starred ? 'active' : ''}`}
                  onClick={() => void onToggleStar(inspected)}
                >
                  <Star /> {inspected.starred ? '取消收藏' : '加入收藏'}
                </button>

                {deleteTarget !== inspected.id ? (
                  <button
                    type="button"
                    className="outline sm danger-text"
                    disabled={busy || loading}
                    onClick={() => setDeleteTarget(inspected.id)}
                  >
                    <Trash2 /> 删除记录
                  </button>
                ) : (
                  <div className="delete-confirm-group">
                    <button
                      type="button"
                      className="chip-btn"
                      disabled={busy || loading}
                      onClick={() => {
                        setDeleteTarget(null)
                        void onDeleteImage(deleteTarget, false)
                      }}
                    >
                      仅移出索引
                    </button>
                    <button
                      type="button"
                      className="chip-btn danger-chip"
                      disabled={busy || loading || !inspection?.url}
                      title={inspection?.url ? undefined : '无法预览本地 PNG 时只能移出索引'}
                      onClick={() => {
                        setDeleteTarget(null)
                        void onDeleteImage(deleteTarget, true)
                      }}
                    >
                      同时删除本地 PNG
                    </button>
                    <button type="button" className="chip-btn" onClick={() => setDeleteTarget(null)}>
                      取消
                    </button>
                  </div>
                )}
              </div>
            </aside>
          )}
        </div>
      )}
    </section>
  )
}
