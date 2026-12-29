import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, Expand, Maximize, Trash2, X } from 'lucide-react'
import type { ArchiveEntry } from '../types/domain'
import type { Inspection } from '../lib/useArchiveMedia'

export function GalleryDialog({ title, kind, onClose, onStep, children }: {
  title: string
  kind: 'viewer' | 'delete'
  onClose: () => void
  onStep?: (delta: number) => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])

  return (
    <dialog ref={ref} className={`gallery-${kind}-dialog`} aria-label={title}
      onCancel={(e) => { e.preventDefault(); onClose() }}
      onClick={(e) => { if (e.target === ref.current) onClose() }}
      onKeyDown={(event) => {
        if (!onStep || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          onStep(event.key === 'ArrowLeft' ? -1 : 1)
        }
      }}>
      {children}
    </dialog>
  )
}

export function GalleryViewer({ image, inspection, index, count, onStep, onRetry, onClose }: {
  image: ArchiveEntry
  inspection?: Inspection
  index: number
  count: number
  onStep: (delta: number) => void
  onRetry: () => void
  onClose: () => void
}) {
  const [actual, setActual] = useState(false)
  const [decodeFailed, setDecodeFailed] = useState(false)
  const url = inspection?.url
  function step(delta: number) {
    if (index + delta < 0 || index + delta >= count) return
    setActual(false)
    setDecodeFailed(false)
    onStep(delta)
  }

  return (
    <GalleryDialog title="作品大图" kind="viewer" onClose={onClose} onStep={step}>
      <div className="gallery-viewer">
        <header>
          <span className="mono-token">Seed {image.seed}</span>
          <span>{image.width} × {image.height}</span>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭大图"><X /></button>
        </header>
        <div key={image.id} className={`gallery-viewer-canvas${actual ? ' is-actual' : ''}`}>
          {url && !decodeFailed ? (
            <img src={url} alt={`原图 Seed ${image.seed}`} onError={() => setDecodeFailed(true)}
              onDoubleClick={() => setActual((value) => !value)} />
          ) : inspection?.error || decodeFailed ? (
            <div className="gallery-viewer-error">
              <p role="alert">{inspection?.error || '原图无法显示。'}</p>
              <button type="button" className="outline" onClick={() => { setDecodeFailed(false); onRetry() }}>
                重试预览
              </button>
            </div>
          ) : <span role="status">正在读取原图…</span>}
        </div>
        <footer>
          <button type="button" className="outline sm" disabled={index === 0} onClick={() => step(-1)}>
            <ArrowLeft /> 上一张
          </button>
          <span aria-live="polite">本页 <span>{index + 1} / {count}</span></span>
          <button type="button" className="outline sm" disabled={index === count - 1} onClick={() => step(1)}>
            下一张 <ArrowRight />
          </button>
          <button type="button" className="outline sm" disabled={!url || decodeFailed}
            onClick={() => setActual((value) => !value)}>
            {actual ? <><Maximize /> 适应窗口</> : <><Expand /> 实际尺寸</>}
          </button>
        </footer>
      </div>
    </GalleryDialog>
  )
}

export function GalleryDeleteDialog({ image, canDeleteFile, preview, onDelete, onClose }: {
  image: ArchiveEntry
  canDeleteFile: boolean
  preview: boolean
  onDelete: (deleteFile: boolean) => void
  onClose: () => void
}) {
  return (
    <GalleryDialog title="删除归档记录" kind="delete" onClose={onClose}>
      <div className="gallery-delete-body">
        <h2><Trash2 /> 删除归档记录</h2>
        <p className="gallery-delete-target">
          <strong>Seed {image.seed}</strong>
          <span dir="auto">{image.path}</span>
        </p>
        <p>{preview ? '请选择要模拟的删除方式。' : '仅移出索引会保留 PNG 文件，重新扫描后可再次显示。'}</p>
        <p className="gallery-delete-warning">
          {preview ? '浏览器预览只移除本页记录，不会修改本地文件。'
            : canDeleteFile ? '同时删除原图会移除本地 PNG，无法撤销。' : '原图未能显示，目前只能移出索引。'}
        </p>
        <footer>
          <button type="button" className="outline sm" onClick={onClose}>取消</button>
          <button type="button" className="outline sm" onClick={() => onDelete(false)}>仅移出索引</button>
          <button type="button" className="outline sm gallery-remove-file"
            disabled={!canDeleteFile} onClick={() => onDelete(true)}>同时删除本地 PNG</button>
        </footer>
      </div>
    </GalleryDialog>
  )
}
