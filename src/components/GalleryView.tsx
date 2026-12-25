import { useEffect, useMemo, useRef, useState } from 'react'
import {
  FolderOpen,
  Grid,
  RefreshCw,
  RotateCcw,
  Search,
  Star,
  Trash2,
  X,
} from 'lucide-react'
import type { ArchiveQueryParams, StudioIpc } from '../lib/ipc'
import { modelDisplayName } from '../lib/recipe'
import type { ArchivedImage, ModelId, StudioSettings } from '../types/domain'

interface GalleryViewProps {
  client: StudioIpc
  settings: StudioSettings
  busy: boolean
  images: ArchivedImage[]
  imageUrls: Record<string, string>
  onEnsureImageUrl: (id: string) => void
  onQueryArchive: (params: ArchiveQueryParams) => Promise<void>
  onReindexArchive: () => Promise<void>
  onToggleStar: (img: ArchivedImage) => Promise<void>
  onDeleteImage: (id: string, deleteFile: boolean) => Promise<void>
  onRestoreToWorkbench: (img: ArchivedImage) => void
  onChooseDirectory: () => void
}

const INITIAL_BATCH_SIZE = 24
const PROGRESSIVE_BATCH_SIZE = 24

function isXyCompositeImage(img: ArchivedImage): boolean {
  return (
    img.tags.includes('xy-grid')
    || img.resolved.prompt.trim().toLowerCase().startsWith('xy-grid')
  )
}

export function GalleryView({
  settings,
  busy,
  images,
  imageUrls,
  onEnsureImageUrl,
  onQueryArchive,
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
  const [confirmDeleteFile, setConfirmDeleteFile] = useState(false)
  const gridRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void onQueryArchive({
        searchQuery: searchQuery.trim() || null,
        tag: selectedTag,
        model: modelFilter || null,
        starredOnly,
        limit: 100,
        offset: 0,
      })
    }, 60)
    return () => window.clearTimeout(timer)
  }, [searchQuery, selectedTag, modelFilter, starredOnly, onQueryArchive])

  // Progressive image hydration without depending on `imageUrls` (prevents O(N^2) re-trigger storm).
  useEffect(() => {
    if (images.length === 0) return

    // Immediately load the first viewport batch
    const initialCount = Math.min(images.length, INITIAL_BATCH_SIZE)
    for (let i = 0; i < initialCount; i += 1) {
      onEnsureImageUrl(images[i].id)
    }
    if (images.length <= initialCount) return

    // Use IntersectionObserver when supported in native desktop WebViews
    let observer: IntersectionObserver | null = null
    if (typeof IntersectionObserver === 'function' && gridRef.current) {
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              const id = (entry.target as HTMLElement).dataset.imageId
              if (id) {
                onEnsureImageUrl(id)
                observer?.unobserve(entry.target)
              }
            }
          }
        },
        { rootMargin: '240px' },
      )
      const nodes = gridRef.current.querySelectorAll<HTMLElement>('[data-image-id]')
      nodes.forEach((node) => observer?.observe(node))
    }

    // Progressive background batching so items #25..#100 also hydrate cleanly without scroll dependency
    let cursor = initialCount
    const interval = window.setInterval(() => {
      const end = Math.min(images.length, cursor + PROGRESSIVE_BATCH_SIZE)
      for (let i = cursor; i < end; i += 1) {
        onEnsureImageUrl(images[i].id)
      }
      cursor = end
      if (cursor >= images.length) {
        window.clearInterval(interval)
      }
    }, 40)

    return () => {
      observer?.disconnect()
      window.clearInterval(interval)
    }
  }, [images, onEnsureImageUrl])

  const inspected = useMemo(
    () => images.find((img) => img.id === selectedId) ?? images[0] ?? null,
    [images, selectedId],
  )

  const inspectedId = inspected?.id ?? null
  useEffect(() => {
    if (inspectedId) {
      onEnsureImageUrl(inspectedId)
    }
  }, [inspectedId, onEnsureImageUrl])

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
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="icon-btn-sm"
              aria-label="清空搜索词"
              onClick={() => setSearchQuery('')}
            >
              <X />
            </button>
          )}
        </div>

        <select
          aria-label="按模型筛选图库"
          value={modelFilter}
          onChange={(e) => setModelFilter(e.target.value as ModelId | '')}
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
          onClick={() => setStarredOnly((v) => !v)}
        >
          <Star /> 仅看收藏
        </button>
      </div>

      {topTags.length > 0 && (
        <div className="gallery-tag-chips" role="group" aria-label="热门标签筛选">
          {selectedTag && (
            <button
              type="button"
              className="chip-btn active"
              onClick={() => setSelectedTag(null)}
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
                onClick={() => setSelectedTag(tag)}
              >
                {tag}
              </button>
            ))}
        </div>
      )}

      {images.length === 0 ? (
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
              const src = imageUrls[item.id]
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
                    setConfirmDeleteFile(false)
                    onEnsureImageUrl(item.id)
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
                {imageUrls[inspected.id] && (
                  <img
                    src={imageUrls[inspected.id]}
                    alt={inspected.resolved.prompt || '作品详情'}
                  />
                )}
              </div>

              <div className="inspector-primary-actions">
                <button
                  type="button"
                  className="primary full-width"
                  onClick={() => onRestoreToWorkbench(inspected)}
                >
                  <RotateCcw /> 一键回填至工作台
                </button>
              </div>

              <div className="inspector-meta-grid">
                <div>
                  <span className="muted-caption">模型</span>
                  <strong>{modelDisplayName(inspected.model, inspected.recipe.effort)}</strong>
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
                    {inspected.recipe.steps} 步 · CFG {inspected.recipe.scale}
                  </strong>
                </div>
              </div>

              <div className="inspector-block">
                <span className="muted-caption">正向提示词</span>
                <pre className="prompt-readout">
                  {inspected.recipe.prompt || inspected.resolved.prompt || '(无)'}
                </pre>
              </div>

              {(inspected.recipe.negativePrompt || inspected.resolved.negativePrompt) && (
                <div className="inspector-block">
                  <span className="muted-caption">反向提示词</span>
                  <pre className="prompt-readout">
                    {inspected.recipe.negativePrompt || inspected.resolved.negativePrompt}
                  </pre>
                </div>
              )}

              {inspected.recipe.characters.length > 0 && (
                <div className="inspector-block">
                  <span className="muted-caption">
                    多角色提示词 ({inspected.recipe.characters.length})
                  </span>
                  <ul className="inspector-char-list">
                    {inspected.recipe.characters.map((ch, i) => (
                      <li key={i}>
                        <span className="meta-pill mono-token">
                          #{i + 1}{' '}
                          {ch.position ? `(${ch.position.x.toFixed(2)}, ${ch.position.y.toFixed(2)})` : 'AI'}
                        </span>
                        <code>{ch.prompt}</code>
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

                {!confirmDeleteFile ? (
                  <button
                    type="button"
                    className="outline sm danger-text"
                    onClick={() => setConfirmDeleteFile(true)}
                  >
                    <Trash2 /> 删除记录
                  </button>
                ) : (
                  <div className="delete-confirm-group">
                    <button
                      type="button"
                      className="chip-btn"
                      onClick={() => {
                        setConfirmDeleteFile(false)
                        void onDeleteImage(inspected.id, false)
                      }}
                    >
                      仅移出索引
                    </button>
                    <button
                      type="button"
                      className="chip-btn danger-chip"
                      onClick={() => {
                        setConfirmDeleteFile(false)
                        void onDeleteImage(inspected.id, true)
                      }}
                    >
                      同时删除本地 PNG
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
