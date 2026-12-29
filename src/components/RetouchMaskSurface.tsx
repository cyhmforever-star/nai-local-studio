import {
  memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode,
} from 'react'
import { Eye, EyeOff, Focus, Hand, ZoomIn, ZoomOut } from 'lucide-react'
import type { LocatePoint, Selection } from '../types/retouch'
import {
  applyBrush, brushRuns, clamp, focusBounds, renderMask, selectionBounds, transformShape, union, validSelection,
  type Bounds, type BrushTool, type MaskDraft, type Point, type Runs, type Size,
} from '../lib/retouchMask'
import '../styles/retouchMask.css'

type OverlayProps = { selection: Selection | null; blend: boolean; focus?: boolean }

const pct = (n: number) => n * 100 + '%'
function position(rect: Bounds, size: Size) {
  return {
    left: pct(rect.x / size.width), top: pct(rect.y / size.height),
    width: pct(rect.width / size.width), height: pct(rect.height / size.height),
  }
}

// A supported long, narrow image can exceed the browser's maximum canvas
// side. Rasterize once in source coordinates so blends cross tile seams.
function canvasTiles({ width, height }: Size) {
  const side = 16_384
  const tiles: Bounds[] = []
  for (let y = 0; y < height; y += side) for (let x = 0; x < width; x += side) {
    tiles.push({ x, y, width: Math.min(width - x, side), height: Math.min(height - y, side) })
  }
  return tiles
}

/** Shared by the live editor and the version comparison. Place in an image-sized container. */
export const RetouchMaskOverlay = memo(function RetouchMaskOverlay({ selection, blend, focus }: OverlayProps) {
  const canvases = useRef<(HTMLCanvasElement | null)[]>([])
  const buffer = useRef<ImageData | null>(null)
  const tiles = useMemo(() => validSelection(selection) ? canvasTiles(selection) : null, [selection])
  useLayoutEffect(() => {
    if (!tiles || !selection || typeof CanvasRenderingContext2D === 'undefined') {
      buffer.current = null
      return
    }
    const context = canvases.current[0]?.getContext('2d')
    if (!context) return
    const { width, height } = selection
    if (!buffer.current || buffer.current.width !== width || buffer.current.height !== height) {
      buffer.current = context.createImageData(width, height)
    }
    const pixels = new Uint32Array(buffer.current.data.buffer)
    renderMask(selection, blend, pixels)
    const image = buffer.current
    tiles.forEach(({ x, y, width, height }, i) => {
      canvases.current[i]?.getContext('2d')?.putImageData(image, -x, -y, x, y, width, height)
    })
  }, [selection, blend, tiles])

  if (!selection || !tiles) return null
  const crop = focus && focusBounds(selection)
  return <>
    {tiles.map((tile, i) => <canvas key={i} className="rt-mask-overlay" ref={node => { canvases.current[i] = node }}
      width={tile.width} height={tile.height} style={position(tile, selection)} aria-hidden="true" />)}
    {crop && <span className="rt-mask-crop" role="img" aria-label="聚焦查看范围" style={position(crop, selection)} />}
  </>
})

export type MaskTool = BrushTool | 'box' | 'locate' | 'exclude' | 'pan'
interface SurfaceProps extends Size, OverlayProps {
  src: string
  tool: MaskTool
  onTool: (tool: MaskTool) => void
  draft: MaskDraft
  diameter: number
  points: LocatePoint[]
  onPoint: (point: LocatePoint) => void
  onStart: (box: boolean) => void
  onDrag: (draft: MaskDraft | null) => void
  onCommit: (draft: MaskDraft) => void
  children: ReactNode
}

const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const
type Handle = typeof handles[number] | 'move' | 'new'
type Drag = { pointerId: number; start: Point; original: MaskDraft } & (
  | { tool: 'box'; handle: Handle }
  | { tool: BrushTool; stroke: Runs; last: Point }
  | { tool: 'pan'; offset: Point }
)

const reset = { zoom: 1, x: 0, y: 0 }
const maxZoom = 16

function boundedView(window: Size, photo: Size, zoom: number, x: number, y: number) {
  const maxX = Math.max(0, (photo.width - window.width) / 2 + 12)
  const maxY = Math.max(0, (photo.height - window.height) / 2 + 12)
  return { zoom, x: clamp(x, -maxX, maxX), y: clamp(y, -maxY, maxY) }
}

function pointer(e: PointerEvent, rect: DOMRect, size: Size, edge: boolean) {
  // Multiply before dividing so an exact pixel boundary (e.g. 58 / 200 * 100)
  // is not rounded down to the preceding pixel at integer zoom levels.
  const coord = (n: number, displayed: number, limit: number) => edge
    ? clamp(Math.round(n * limit / displayed), 0, limit) : clamp(Math.floor(n * limit / displayed), 0, limit - 1)
  return {
    x: coord(e.clientX - rect.left, rect.width, size.width),
    y: coord(e.clientY - rect.top, rect.height, size.height),
  }
}

function changeBox(size: Size, draft: MaskDraft, handle: Handle, start: Point, end: Point): MaskDraft {
  const { width, height } = size
  const { shape } = draft
  if (handle === 'new' || !shape) {
    return { ...draft, shape: {
      x: Math.min(start.x, end.x, width - 1), y: Math.min(start.y, end.y, height - 1),
      width: Math.max(1, Math.abs(end.x - start.x)), height: Math.max(1, Math.abs(end.y - start.y)),
    } }
  }
  const dx = end.x - start.x, dy = end.y - start.y
  let x = shape.x, y = shape.y, w = shape.width, h = shape.height
  if (handle === 'move') {
    x = clamp(x + dx, 0, width - w)
    y = clamp(y + dy, 0, height - h)
  } else {
    const right = x + w, bottom = y + h
    if (handle.includes('w')) { x = clamp(x + dx, 0, right - 1); w = right - x }
    if (handle.includes('n')) { y = clamp(y + dy, 0, bottom - 1); h = bottom - y }
    if (handle.includes('e')) w = clamp(w + dx, 1, width - x)
    if (handle.includes('s')) h = clamp(h + dy, 1, height - y)
  }
  return { ...draft, shape: transformShape(shape, { x, y, width: w, height: h }) }
}

export function RetouchMaskSurface(props: SurfaceProps) {
  const { width, height, src, selection, blend, focus, tool, diameter, draft, points, children } = props
  const { onTool, onStart, onDrag, onCommit, onPoint } = props
  const viewport = useRef<HTMLDivElement>(null)
  const photo = useRef<HTMLDivElement>(null)
  const active = useRef<Drag | null>(null)
  const [view, setView] = useState(reset)
  const [hidden, setHidden] = useState(false)
  const [cursor, setCursor] = useState<Point | null>(null)
  const selectionRect = useMemo(() => selectionBounds(selection), [selection])
  const brushing = tool === 'paint' || tool === 'erase' || tool === 'protect'

  function zoomAt(factor: number, client?: Point) {
    const outer = viewport.current?.getBoundingClientRect()
    const image = photo.current?.getBoundingClientRect()
    if (!outer || !image || active.current) return
    setCursor(null)
    setView(v => {
      const zoom = clamp(v.zoom * factor, 1, maxZoom)
      const scale = zoom / v.zoom
      const x = client ? client.x - outer.left - outer.width / 2 : 0
      const y = client ? client.y - outer.top - outer.height / 2 : 0
      return zoom === 1 ? reset : boundedView(outer, { width: image.width * scale, height: image.height * scale },
        zoom, x + (v.x - x) * scale, y + (v.y - y) * scale)
    })
  }

  function zoomSelection() {
    const rect = selectionRect
    const image = photo.current?.getBoundingClientRect()
    const outer = viewport.current?.getBoundingClientRect()
    if (!rect || !image?.width || !image.height || !outer) return
    const w = image.width / view.zoom, h = image.height / view.zoom
    const zoom = clamp(0.75 * Math.min(outer.width * width / (w * rect.width), outer.height * height / (h * rect.height)), 1, maxZoom)
    setView(boundedView(outer, { width: w * zoom, height: h * zoom }, zoom,
      (0.5 - (rect.x + rect.width / 2) / width) * w * zoom,
      (0.5 - (rect.y + rect.height / 2) / height) * h * zoom))
  }

  useEffect(() => {
    const node = viewport.current!
    function wheel(e: WheelEvent) {
      e.preventDefault()
      if (e.deltaY) zoomAt(e.deltaY > 0 ? 0.85 : 1 / 0.85, { x: e.clientX, y: e.clientY })
    }
    const resize = typeof ResizeObserver !== 'undefined' && new ResizeObserver(() => {
      const outer = node.getBoundingClientRect(), image = photo.current?.getBoundingClientRect()
      if (outer.width && image?.width) setView(v => boundedView(outer, image, v.zoom, v.x, v.y))
    })
    if (resize) resize.observe(node)
    node.addEventListener('wheel', wheel, { passive: false })
    return () => {
      if (resize) resize.disconnect()
      node.removeEventListener('wheel', wheel)
    }
  }, [])

  function cancel() {
    if (active.current) {
      active.current = null
      onDrag(null)
    }
    setCursor(null)
  }

  useEffect(() => {
    window.addEventListener('blur', cancel)
    return () => window.removeEventListener('blur', cancel)
  })
  useEffect(() => { setHidden(false) }, [selection, blend, focus])

  function begin(e: PointerEvent<HTMLDivElement>) {
    if (active.current || (e.button !== 0 && e.button !== 1)) return
    const rect = e.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    e.preventDefault()
    e.currentTarget.focus({ preventScroll: true })
    const start = pointer(e, rect, props, tool === 'box')
    const base = { pointerId: e.pointerId, start, original: draft }
    const pan = tool === 'pan' || e.button === 1
    if (hidden && !pan) {
      setHidden(false)
      return
    }
    if (!pan && (tool === 'locate' || tool === 'exclude')) {
      onPoint({ x: (start.x + 0.5) / width, y: (start.y + 0.5) / height, exclude: tool === 'exclude' || e.shiftKey })
      return
    }
    try { e.currentTarget.setPointerCapture?.(e.pointerId) } catch { return }
    if (pan) {
      active.current = { ...base, start: { x: e.clientX, y: e.clientY }, tool: 'pan', offset: view }
    } else if (tool === 'box') {
      const handle = (e.target as HTMLElement).dataset.handle as Handle | undefined
      active.current = { ...base, tool, handle: handle ?? 'new' }
      onStart(true)
    } else if (brushing) {
      const stroke = brushRuns(props, start, start, diameter)
      active.current = { ...base, tool, last: start, stroke }
      onStart(false)
      onDrag(applyBrush(draft, tool, stroke))
    }
  }

  function move(e: PointerEvent<HTMLDivElement>, finish: boolean) {
    const drag = active.current
    if (drag && drag.pointerId !== e.pointerId) return
    const rect = e.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return cancel()
    const end = pointer(e, rect, props, drag?.tool === 'box')
    if (brushing && drag?.tool !== 'pan') setCursor(end)
    if (!drag) return
    if (finish) active.current = null
    if (drag.tool === 'pan') {
      setView(boundedView(viewport.current!.getBoundingClientRect(), rect, view.zoom,
        drag.offset.x + e.clientX - drag.start.x, drag.offset.y + e.clientY - drag.start.y))
      return
    }
    let next: MaskDraft
    if (drag.tool === 'box') {
      if (drag.start.x === end.x && drag.start.y === end.y) {
        onDrag(finish ? null : drag.original)
        return
      }
      next = changeBox(props, drag.original, drag.handle, drag.start, end)
    } else {
      if (drag.last.x !== end.x || drag.last.y !== end.y) {
        drag.stroke = union(drag.stroke, brushRuns(props, drag.last, end, diameter))
        drag.last = end
      }
      next = applyBrush(drag.original, drag.tool, drag.stroke)
    }
    if (finish) onCommit(next)
    else onDrag(next)
  }

  function key(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape' && active.current) {
      e.preventDefault()
      e.stopPropagation()
      cancel()
      return
    }
    if (tool !== 'box' || e.ctrlKey || e.metaKey || e.altKey || active.current) return
    const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
    const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
    const initial = e.key === 'Enter' && !draft.shape
    if (!initial && (!(dx || dy) || !draft.shape)) return
    e.preventDefault()
    if (hidden) {
      setHidden(false)
      return
    }
    onStart(true)
    onCommit(initial ? changeBox(props, draft, 'new',
      { x: Math.floor(width * 0.375), y: Math.floor(height * 0.375) },
      { x: Math.ceil(width * 0.625), y: Math.ceil(height * 0.625) })
      : changeBox(props, draft, e.shiftKey ? 'se' : 'move', { x: 0, y: 0 }, { x: dx, y: dy }))
  }

  return <>
    <div ref={viewport} className="rt-mask-viewport">
      <div ref={photo} className="rt-mask-photo" data-tool={tool} tabIndex={0} role="group" aria-label="选区画布"
        style={{
          aspectRatio: width + '/' + height,
          width: 'calc(min(100cqw - 24px, (100cqh - 24px) * ' + (width / height) + ') * ' + view.zoom + ')',
          left: 'calc(50% + ' + view.x + 'px)', top: 'calc(50% + ' + view.y + 'px)',
        }}
        onPointerDown={begin} onPointerMove={e => move(e, false)} onPointerUp={e => move(e, true)}
        onLostPointerCapture={e => { if (active.current?.pointerId === e.pointerId) cancel() }}
        onPointerCancel={cancel} onPointerLeave={() => setCursor(null)} onKeyDown={key}>
        <img alt="微调原图" src={src} draggable={false} />
        {!hidden && <>
          <RetouchMaskOverlay selection={selection} blend={blend} focus={focus} />
          {draft.shape && tool === 'box' &&
            <span className="rt-mask-box" aria-hidden="true" data-handle="move" style={position(draft.shape, props)}>
              {handles.map(h => <i key={h} data-handle={h} />)}
            </span>}
          {points.map(({ x, y, exclude }, i) =>
            <span key={i} className={'rt-mask-point' + (exclude ? ' exclude' : '')}
              style={{ left: pct(x), top: pct(y) }} aria-hidden="true">{exclude ? '−' : '+'}</span>)}
        </>}
        {!hidden && brushing && cursor && <span className="rt-mask-cursor" aria-hidden="true" style={{
          left: pct((cursor.x + 0.5) / width), top: pct((cursor.y + 0.5) / height), width: pct(diameter / width),
        }} />}
      </div>
    </div>
    <div className="rt-mask-foot">
      <div className="rt-mask-key">{hidden ? '正在查看原图' : children}</div>
      <div className="rt-mask-actions" role="group" aria-label="查看选区">
        <button type="button" aria-label="隐藏范围" data-help="暂时隐藏选区和标记，再点一次恢复显示"
          aria-pressed={hidden} onClick={() => setHidden(!hidden)}>{hidden ? <EyeOff /> : <Eye />}</button>
        <button type="button" aria-label="放大到选区" data-help="把实际允许修改的区域移到画布中央并放大查看"
          disabled={!selectionRect} onClick={zoomSelection}><Focus /></button>
        <button type="button" aria-label="平移画布" data-help="放大后拖动画面查看细节，也可以按住鼠标中键拖动"
          aria-pressed={tool === 'pan'} onClick={() => onTool(tool === 'pan' ? 'box' : 'pan')}><Hand /></button>
        <button type="button" aria-label="缩小画布" data-help="缩小当前视图，保留实际修改范围"
          disabled={view.zoom <= 1} onClick={() => zoomAt(2 / 3)}><ZoomOut /></button>
        <button type="button" aria-label="适应画布" className="rt-mask-fit" data-help="恢复完整画面，重置平移和缩放"
          onClick={() => setView(reset)}>{Math.round(view.zoom * 100)}%</button>
        <button type="button" aria-label="放大画布" data-help="放大当前视图，也可以在图片上滚动鼠标滚轮"
          disabled={view.zoom >= maxZoom} onClick={() => zoomAt(1.5)}><ZoomIn /></button>
      </div>
    </div>
  </>
}
