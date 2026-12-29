import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  AlertTriangle, ArrowLeft, ArrowRight, FolderOpen, Grid, History, Images, Loader2,
  RefreshCw, Search, SearchX, Star, X,
} from 'lucide-react'
import { errorMessage, type StudioIpc } from '../lib/ipc'
import { modelDisplayName } from '../lib/recipe'
import { useVisibleThumbnails, type Inspection } from '../lib/useArchiveMedia'
import type { ArchiveEntry, ModelId, StudioSettings } from '../types/domain'
import { GalleryViewer } from './GalleryDialogs'
import { GalleryInspector } from './GalleryInspector'

interface GalleryViewProps {
  client: StudioIpc
  settings: StudioSettings
  busy: boolean
  images: ArchiveEntry[]
  thumbnails: Record<string, string>
  inspections: Record<string, Inspection>
  onEnsureThumbnail: (img: ArchiveEntry) => void
  onEnsureImage: (img: ArchiveEntry, retry?: boolean) => void
  revision: number
  onPageLoaded: (images: ArchiveEntry[]) => void
  onReindexArchive: () => Promise<void>
  onToggleStar: (img: ArchiveEntry) => Promise<void>
  onDeleteImage: (id: string, deleteFile: boolean) => Promise<void>
  onRetouch?: (image: ArchiveEntry | null) => void
  onRestoreToWorkbench: (img: ArchiveEntry) => void | Promise<void>
  onUseBase?: (dataUrl: string) => void
  baseImageUrl?: string
  onChooseDirectory: () => void
}

const PAGE_SIZE = 50
const initialQuery = { page: 0, search: '', tag: null as string | null, model: '' as ModelId | '', starredOnly: false }
type Query = typeof initialQuery

function useGalleryPage(client: StudioIpc, revision: number, onPageLoaded: GalleryViewProps['onPageLoaded']) {
  const [query, setQuery] = useState(initialQuery)
  const [result, setResult] = useState<{
    query: Query
    revision: number
    hasMore: boolean
    error: string
  }>()

  useLayoutEffect(() => {
    // Invalidate the previous read immediately, including the search debounce.
    let active = true
    const timer = window.setTimeout(() => {
      void client.listArchivedImages({
        searchQuery: query.search.trim() || null,
        tag: query.tag, model: query.model || null, starredOnly: query.starredOnly,
        offset: query.page * PAGE_SIZE, limit: PAGE_SIZE + 1,
      }).then((rows) => {
        if (!active) return
        if (rows.length === 0 && query.page > 0) {
          setQuery({ ...query, page: query.page - 1 })
          return
        }
        setResult({ query, revision, hasMore: rows.length > PAGE_SIZE, error: '' })
        onPageLoaded(rows.slice(0, PAGE_SIZE))
      }).catch((err) => {
        if (!active) return
        setResult({ query, revision, hasMore: false, error: errorMessage(err) })
        onPageLoaded([])
      })
    }, query.search ? 60 : 0)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [client, query, revision, onPageLoaded])

  // Keep a previous page visible while filtering, but never allow its rows
  // to be restored, starred or deleted as though they matched the new query.
  const navigating = result?.query !== query
  const loading = navigating || result?.revision !== revision
  return { query, setQuery, result, navigating, loading }
}

function pageTags(images: ArchiveEntry[]) {
  const counts = new Map<string, number>()
  for (const img of images) {
    for (const tag of img.tags) {
      if (!tag || tag === 'very aesthetic' || tag === 'masterpiece' || tag === 'no text') continue
      counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
  }
  return Array.from(counts).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([tag]) => tag)
}

export function GalleryView({
  client, settings, busy, images, thumbnails, inspections, onEnsureThumbnail, onEnsureImage,
  revision, onPageLoaded, onReindexArchive, onToggleStar, onDeleteImage, onRestoreToWorkbench,
  onChooseDirectory, onUseBase, baseImageUrl, onRetouch,
}: GalleryViewProps) {
  const { query, setQuery, result, navigating, loading } = useGalleryPage(client, revision, onPageLoaded)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [viewerId, setViewerId] = useState<string | null>(null)
  const [operation, setOperation] = useState<'scan' | 'star' | 'delete' | 'restore' | null>(null)
  const [operationError, setOperationError] = useState('')
  const gridRef = useRef<HTMLDivElement>(null)
  const gridFocus = useRef(false)
  const activeIndex = Math.max(0, images.findIndex((item) => item.id === selectedId))
  const selected = images[activeIndex]
  const tags = useMemo(() => pageTags(images), [images])
  const filterCount = [query.search.trim(), query.model, query.tag, query.starredOnly].filter(Boolean).length
  const page = result?.query.page ?? 0
  const multiplePages = Boolean(page || result?.hasMore)
  const locked = busy || operation !== null
  const disabled = locked || navigating
  const queryError = !loading && result?.error

  useVisibleThumbnails(gridRef, images, onEnsureThumbnail)
  useEffect(() => {
    if (gridRef.current) gridRef.current.scrollTop = 0
  }, [result?.query])

  useEffect(() => {
    if (!navigating && selected) {
      onEnsureImage(selected)
      setSelectedId(selected.id)
    }
  }, [selected, navigating, onEnsureImage])

  useEffect(() => {
    if (viewerId !== null && viewerId !== selected?.id) setViewerId(null)
  }, [selected?.id, viewerId])

  function tileButtons() {
    return Array.from(gridRef.current?.querySelectorAll<HTMLButtonElement>('.gallery-tile') ?? [])
  }

  useEffect(() => {
    if (!gridFocus.current || viewerId !== null || disabled) return
    gridFocus.current = false
    const button = tileButtons()[activeIndex]
    button?.focus({ preventScroll: true })
    button?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex, disabled, viewerId])

  function changeQuery(changes: Partial<Query>) {
    setQuery({ ...query, page: 0, ...changes })
    setSelectedId(null)
    setViewerId(null)
    setOperationError('')
  }

  function view(index: number, expand = false) {
    if (disabled || !images[index]) return
    setSelectedId(images[index].id)
    if (expand) setViewerId(images[index].id)
  }

  function tileKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key === 'Enter') {
      event.preventDefault()
      view(index, true)
      return
    }
    const buttons = tileButtons()
    // Tiles have different positioned card parents, so their local offsetTop
    // values are all zero. Measure in viewport coordinates instead.
    const top = buttons[0].getBoundingClientRect().top
    const nextRow = buttons.findIndex((node) => node.getBoundingClientRect().top > top + 1)
    const columns = nextRow > 0 ? nextRow : buttons.length
    const targets: Record<string, number> = {
      ArrowLeft: index - 1, ArrowRight: index + 1,
      ArrowUp: Math.max(index - columns, 0), ArrowDown: Math.min(index + columns, buttons.length - 1),
      Home: 0, End: buttons.length - 1,
    }
    const target = targets[event.key]
    if (target === undefined) return
    event.preventDefault()
    if (target === index || !buttons[target]) return
    gridFocus.current = true
    view(target)
  }

  async function run(action: NonNullable<typeof operation>, task: () => void | Promise<void>) {
    if (locked) return
    setOperation(action)
    setOperationError('')
    try {
      await task()
    } catch (err) {
      setOperationError(errorMessage(err))
    } finally {
      setOperation(null)
    }
  }

  return (
    <section className="gallery-view" aria-label="本地 PNG 归档图库">
      <header className="gallery-toolbar">
        <div className="gallery-title-group">
          <h1>本地图库</h1>
          {!queryError && <span className="gallery-count" aria-live="polite">
            {navigating ? '读取中…' : <>{multiplePages && '本页 '}<span>{images.length} 张 PNG</span></>}
          </span>}
          <span className="gallery-dir-path" title={settings.archiveDir}>
            {settings.archiveDir || '默认归档目录'}
          </span>
        </div>
        <div className="gallery-toolbar-actions">
          {onRetouch && (
            <button type="button" className="outline sm" disabled={locked} aria-haspopup="dialog"
              data-help="找回所有微调版本，比较结果或选择修改起点。"
              onClick={() => onRetouch(null)}><History /> 微调历史</button>
          )}
          <button type="button" className="outline sm" disabled={locked} aria-label="重新扫描归档目录"
            onClick={() => void run('scan', onReindexArchive)}>
            <RefreshCw className={operation === 'scan' ? 'spin' : undefined} />
            {operation === 'scan' ? '正在扫描…' : '重新扫描'}
          </button>
          <button type="button" className={settings.archiveDir ? 'outline sm' : 'primary'} disabled={locked}
            onClick={onChooseDirectory}>
            <FolderOpen /> {settings.archiveDir ? '更改归档目录' : '选择归档目录'}
          </button>
        </div>
      </header>

      <div className="gallery-filters-bar">
        <div className="gallery-search">
          {loading ? <Loader2 className="spin" /> : <Search />}
          <input aria-label="搜索归档图片" placeholder="搜索提示词、标签、文件名或 Seed" value={query.search}
            onChange={(e) => changeQuery({ search: e.target.value })} />
          {query.search && (
            <button type="button" className="icon-btn-sm" aria-label="清空搜索词"
              onClick={() => changeQuery({ search: '' })}><X /></button>
          )}
        </div>
        <select aria-label="按模型筛选图库" value={query.model}
          onChange={(e) => changeQuery({ model: e.target.value as ModelId | '' })}>
          <option value="">全部模型</option>
          <option value="nai-diffusion-5-full">V5 Full (High)</option>
          <option value="nai-diffusion-5-full-medium">V5 Full (Medium)</option>
          <option value="nai-diffusion-5-curated">V5 Curated</option>
          <option value="nai-diffusion-4-5-full">V4.5 Full</option>
          <option value="nai-diffusion-4-5-curated">V4.5 Curated</option>
        </select>
        <button type="button" className="outline sm gallery-stars" aria-pressed={query.starredOnly}
          onClick={() => changeQuery({ starredOnly: !query.starredOnly })}><Star /> 仅看收藏</button>
        {filterCount > 1 && (
          <button type="button" className="text-button" onClick={() => changeQuery(initialQuery)}>清除筛选</button>
        )}
      </div>

      {(tags.length > 0 || query.tag) && (
        <div className="gallery-tag-row">
          <span>本页标签</span>
          <div className="gallery-tags" role="group" aria-label="热门标签筛选" key={query.tag}>
            {query.tag && (
              <button type="button" className="chip-btn" aria-pressed="true" title={query.tag}
                onClick={() => changeQuery({ tag: null })}>
                <span>{query.tag}</span><X />
              </button>
            )}
            {tags.filter((tag) => tag !== query.tag).map((tag) => (
              <button type="button" key={tag} className="chip-btn" title={tag} disabled={navigating}
                onClick={() => changeQuery({ tag })}><span>{tag}</span></button>
            ))}
          </div>
        </div>
      )}

      {operationError && <p className="gallery-action-error" role="alert">{operationError}</p>}

      {queryError ? (
        <div className="gallery-empty-state" role="alert">
          <AlertTriangle /><h2>读取图库失败</h2><p>{queryError}</p>
          <div className="gallery-toolbar-actions">
            {page > 0 && <button type="button" className="outline" onClick={() => changeQuery({ page: page - 1 })}>
              <ArrowLeft /> 上一页
            </button>}
            <button type="button" className="outline" onClick={() => changeQuery(query)}>
              <RefreshCw /> 重试读取图库
            </button>
          </div>
        </div>
      ) : images.length === 0 ? (
        <div className="gallery-empty-state" role="status">
          {loading ? <><Loader2 className="spin" /><h2>正在读取归档…</h2></> : filterCount > 0 ? (
            <><SearchX /><h2>没有匹配的作品</h2><p>试试其他关键词，或取消上方筛选条件。</p></>
          ) : (
            <>
              <Images />
              <h2>还没有归档作品</h2>
              <p>{client.preview
                ? '预览生成的作品会显示在这里，刷新页面后清空。'
                : '生成后，PNG 原图和配方会显示在这里。已有作品可通过上方的「重新扫描」导入。'}</p>
            </>
          )}
        </div>
      ) : (
        <div className="gallery-workspace" aria-busy={loading}>
          <div className="gallery-browser">
            <div ref={gridRef} className="gallery-grid" role="list" aria-label="归档作品网格">
              {images.map((item, index) => {
                const src = thumbnails[item.id]
                const active = index === activeIndex
                const xy = item.tags.includes('xy-grid') || item.resolved.prompt.trim().toLowerCase().startsWith('xy-grid')
                const starAction = item.starred ? '取消收藏' : '加入收藏'
                return (
                  <article key={item.id} data-image-id={item.id} role="listitem" className="gallery-card"
                    onClick={() => view(index)}>
                    <button type="button" tabIndex={active ? 0 : -1} className="gallery-tile"
                      disabled={disabled} aria-pressed={active} title="查看作品"
                      onDoubleClick={() => view(index, true)} onKeyDown={(event) => tileKey(event, index)}>
                      <span className="gallery-card-thumb">
                        {src ? <img src={src} alt="" /> : <span className="gallery-thumb-fallback" aria-hidden="true">PNG</span>}
                        {item.isRetouch && <span className="gallery-xy">微调</span>}
                        {xy && !item.isRetouch && <span className="gallery-xy"><Grid /> XY 对比矩阵</span>}
                      </span>
                      <span className="gallery-card-caption">
                        <strong>{modelDisplayName(item.model)}</strong>{' '}
                        <span className="mono-token">Seed {item.seed}</span>
                      </span>
                    </button>
                    <button type="button" tabIndex={active ? 0 : -1} className="gallery-star" disabled={disabled}
                      title={`${starAction} · Seed ${item.seed}`} aria-pressed={item.starred}
                      aria-label={active ? starAction : `${item.starred ? '取消收藏' : '收藏'} ${item.seed}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        void run('star', () => onToggleStar(item))
                      }}>
                      <Star />
                    </button>
                  </article>
                )
              })}
            </div>
            <footer className="gallery-browser-footer">
              <span>方向键选图 · Enter 放大</span>
              {multiplePages && (
                <nav className="gallery-pages" aria-label="图库分页">
                  <button type="button" className="chip-btn" disabled={loading || locked || page === 0}
                    onClick={() => changeQuery({ page: page - 1 })}><ArrowLeft /> 上一页</button>
                  <span>第 {page + 1} 页</span>
                  <button type="button" className="chip-btn" disabled={loading || locked || !result?.hasMore}
                    onClick={() => changeQuery({ page: page + 1 })}>下一页 <ArrowRight /></button>
                </nav>
              )}
            </footer>
          </div>

          {selected && <GalleryInspector key={selected.id} client={client} image={selected}
            inspection={inspections[selected.id]} disabled={disabled} loading={loading}
            onRetouch={onRetouch}
            onUseBase={onUseBase} baseImageUrl={baseImageUrl}
            onExpand={() => view(activeIndex, true)} onRetry={() => onEnsureImage(selected, true)}
            onDelete={(deleteFile) => void run('delete', () => onDeleteImage(selected.id, deleteFile))}
            onRestore={() => void run('restore', () => onRestoreToWorkbench(selected))} />}
        </div>
      )}

      {selected && viewerId === selected.id && (
        <GalleryViewer image={selected} inspection={inspections[selected.id]} index={activeIndex} count={images.length}
          onStep={(delta) => view(activeIndex + delta, true)} onRetry={() => onEnsureImage(selected, true)}
          onClose={() => { gridFocus.current = true; setViewerId(null) }} />
      )}
    </section>
  )
}
