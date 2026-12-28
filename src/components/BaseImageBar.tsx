import { useLayoutEffect, useRef, useState, type SyntheticEvent } from 'react'
import { Check, Expand, ImageOff, LoaderCircle, Maximize, SlidersHorizontal, Undo2, X } from 'lucide-react'
import type { BaseImageControls } from '../lib/useBaseImage'
import { StudioDialog } from './StudioDialog'

interface Props {
  base: BaseImageControls
  width: number
  height: number
}

function adjustBase() {
  const section = document.getElementById('studio-references')
  section?.scrollIntoView?.({ block: 'start' })
  document.getElementById('img2img-strength')?.focus({ preventScroll: true })
}

interface Size {
  width: number
  height: number
}

export function BaseImageBar({ base, width, height }: Props) {
  const { image, url } = base
  const [opened, setOpened] = useState(false)
  const [actual, setActual] = useState(false)
  const [source, setSource] = useState<Size>()
  const [failed, setFailed] = useState(false)
  const preview = useRef<HTMLButtonElement>(null)
  const restore = useRef<HTMLButtonElement>(null)

  useLayoutEffect(() => {
    setOpened(false)
    setSource(undefined)
    setFailed(false)
  }, [url])

  function remove() {
    setOpened(false)
    base.remove()
    requestAnimationFrame(() => restore.current?.focus({ preventScroll: true }))
  }

  if (base.reading) {
    return (
      <div className="base-removed" role="status">
        <LoaderCircle className="spin" />
        <span>正在读取{image ? '新' : ''}底图…</span>
        {image && <button type="button" className="chip-btn base-edit" onClick={adjustBase}
          aria-controls="studio-references"><SlidersHorizontal />调参数</button>}
        <button type="button" className="text-button" onClick={base.cancelRead}>取消读取</button>
      </div>
    )
  }

  if (!image || !url) {
    if (!base.canUndo) return null
    return (
      <div className="base-removed" role="status">
        <Check />
        <span>已移除底图，原图已保留</span>
        <button ref={restore} type="button" className="text-button" onClick={() => {
          base.undo()
          requestAnimationFrame(() => preview.current?.focus({ preventScroll: true }))
        }}><Undo2 />撤销</button>
        <button type="button" className="icon-btn-sm" aria-label="关闭底图移除提示" onClick={base.dismiss}><X /></button>
      </div>
    )
  }

  const original = source ? `${source.width} × ${source.height}` : null
  function handleLoad(event: SyntheticEvent<HTMLImageElement>) {
    const el = event.currentTarget
    setSource({ width: el.naturalWidth, height: el.naturalHeight })
    setFailed(false)
  }

  return (
    <div className="current-base" role="region" aria-label="当前重绘底图">
      <button type="button" ref={preview} className="base-thumbnail"
        aria-label={failed ? '当前底图 预览失败' : '当前底图 查看大图'}
        aria-haspopup="dialog" onClick={() => { setActual(false); setOpened(true) }}>
        <span className="base-thumbnail-frame">
          {failed ? <ImageOff /> : <img src={url} alt="Img2Img 底图预览"
            onLoad={handleLoad} onError={() => setFailed(true)} />}
        </span>
        <span>
          <b>当前底图</b>
          <span>{failed ? '预览失败' : '查看大图'} <Expand /></span>
        </span>
      </button>
      <div className="base-values">
        <span>重绘幅度 <b>{image.strength.toFixed(2)}</b></span>
        <span>附加噪声 <b>{image.noise.toFixed(2)}</b></span>
      </div>
      <button type="button" className="chip-btn base-edit" onClick={adjustBase} aria-controls="studio-references"
        title="定位到左侧底图重绘设置"><SlidersHorizontal />调参数</button>
      <button type="button" className="chip-btn base-remove" onClick={remove}
        title="仅从本次配方中移除，不删除原图"><X />移除底图</button>

      {opened && (
        <StudioDialog title="当前底图" className="base-viewer" id="base-preview-title" onClose={() => setOpened(false)}>
          <div className={`base-viewer-image${actual ? ' original' : ''}`} tabIndex={0}>
            {failed ? (
              <p role="alert"><ImageOff />底图无法预览，请更换或移除。</p>
            ) : (
              <img src={url} alt="当前重绘底图原图" onError={() => setFailed(true)} />
            )}
          </div>
          <footer>
            <div>
              <strong>{original && `原图 ${original} · `}输出 {width} × {height}</strong>
              <p>重绘幅度 {image.strength.toFixed(2)} · 附加噪声 {image.noise.toFixed(2)}</p>
            </div>
            <button type="button" className="outline sm" disabled={failed} aria-pressed={actual}
              onClick={() => setActual(!actual)}>
              {actual ? <><Maximize />适应窗口</> : <><Expand />实际尺寸</>}
            </button>
            <button type="button" className="chip-btn base-remove" onClick={remove}><X />移除底图</button>
          </footer>
        </StudioDialog>
      )}
    </div>
  )
}
