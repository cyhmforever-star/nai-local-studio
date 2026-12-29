import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  Brush, CircleMinus, Eraser, MousePointerClick, Redo2, RotateCcw, Shield, SquareDashed, Trash2, Undo2, X,
} from 'lucide-react'
import type { LocatePoint, Region, Selection } from '../types/retouch'
import {
  BLEND_RADIUS, hasSelection, loadMask, maskFromDraft, shapeFromRegion, subtract, validSelection, validSize,
  type MaskDraft, type Size,
} from '../lib/retouchMask'
import { RetouchMaskSurface, type MaskTool } from './RetouchMaskSurface'
export { RetouchMaskOverlay } from './RetouchMaskSurface'

interface RetouchMaskProps extends Size {
  imageId: string
  src: string
  focus: boolean
  blend: boolean
  selection: Selection | null
  onChange: (selection: Selection | null) => void
  suggestion: Region | null
  onLocate: (points: LocatePoint[]) => void
  onShapeEdit?: () => void
  locateDisabled?: boolean
  locateReason?: string
}

const tools = [
  ['locate', MousePointerClick, '点击识别', '点击目标请 agy 定位，使用助手额度'],
  ['box', SquareDashed, '选框', '拖出选框，拖动框内移位，拖边角缩放'],
  ['paint', Brush, '画笔', '涂出允许修改的部分，保护笔标记优先'],
  ['erase', Eraser, '橡皮', '擦掉允许修改的范围，保留保护笔标记'],
  ['protect', Shield, '保护笔', '涂出保护区，开启自然融合时也保持原样'],
] as const
const isPointTool = (tool: MaskTool) => tool === 'locate' || tool === 'exclude'
const maxPoints = 16

// Snapshots share immutable layers. Bound both the undo count and fragmented masks.
function push(stack: MaskDraft[], draft: MaskDraft) {
  const next = [...stack, draft].slice(-48)
  let spans = 0
  for (let i = next.length - 1; i >= 0; i--) {
    const { drawn, erased, protect } = next[i]
    spans += drawn.length + erased.length + protect.length
    if (spans > 350_000) return next.slice(Math.min(i + 1, next.length - 1))
  }
  return next
}

function historyFor(selection: Selection | null) {
  return { past: [] as MaskDraft[], current: loadMask(selection), future: [] as MaskDraft[] }
}

export function RetouchMask(props: RetouchMaskProps) {
  const { width, height, imageId, selection } = props
  if (!validSize(props)) return <p className="message" role="alert">无法按原图尺寸编辑选区，请检查图片尺寸。</p>
  if (selection && (!validSelection(selection) || selection.width !== width || selection.height !== height)) {
    return <p className="message" role="alert">选区与本图不符，请重新打开该作品。</p>
  }
  return <MaskEditor key={imageId + ':' + width + '×' + height} {...props} />
}

function MaskEditor(props: RetouchMaskProps) {
  const { width, height, selection, suggestion, onChange, onShapeEdit, locateDisabled, locateReason, onLocate } = props
  const [tool, setTool] = useState<MaskTool>('box')
  const [diameter, setDiameter] = useState(31)
  const [history, setHistory] = useState(() => historyFor(selection))
  const [drag, setDrag] = useState<{ box: boolean; preview?: MaskDraft } | null>(null)
  const [points, setPoints] = useState<LocatePoint[]>([])
  const [warning, setWarning] = useState('')
  const lastInput = useRef(selection)
  const lastOutput = useRef(selection)
  const lastSuggestion = useRef<Region | null>(null)
  const latestLocate = useRef(onLocate)
  const pointsSent = useRef(false)
  const { past, current, future } = history
  const draft = drag?.preview ?? current
  const mask = useMemo(() => maskFromDraft({ width, height }, draft), [width, height, draft])
  const selectedPixels = useMemo(() => mask
    ? subtract(mask.paint, mask.protect).reduce((sum, [, count]) => sum + count, 0) : 0, [mask])
  const locating = isPointTool(tool)
  const brushing = tool === 'paint' || tool === 'erase' || tool === 'protect'

  useLayoutEffect(() => {
    latestLocate.current = onLocate
    // External restores replace history. A round trip from our own onChange
    // must not flatten the editable shape, brush strokes and exclusions.
    if (lastInput.current !== selection && lastOutput.current !== selection) {
      lastOutput.current = selection
      setHistory(historyFor(selection))
      setDrag(null)
    }
    lastInput.current = selection
  }, [selection, onLocate])

  function publish(next: typeof history) {
    const result = maskFromDraft(props, next.current)
    setDrag(null)
    if (result && !validSelection(result)) {
      setWarning('选区过于零碎，已保留上一步。请简化范围。')
      return
    }
    setWarning('')
    setHistory(next)
    lastOutput.current = result
    onChange(result)
  }

  function commit(next: MaskDraft) {
    publish({ past: push(past, current), current: next, future: [] })
  }

  // A suggestion updates the assistant layer only. Finish any active brush stroke
  // before applying it. Moving/resizing the shape explicitly supersedes a late reply.
  useLayoutEffect(() => {
    if (!suggestion || drag?.box) {
      lastSuggestion.current = suggestion
      return
    }
    if (drag || suggestion === lastSuggestion.current) return
    lastSuggestion.current = suggestion
    const shape = shapeFromRegion(props, suggestion, points)
    if (!shape || !hasSelection(maskFromDraft(props, { ...current, shape, drawn: [] }))) {
      setWarning('建议范围无效或与标记不符，已保留原选区。请手动修正或重新识别。')
      return
    }
    const old = current.shape
    if (old && shape.x === old.x && shape.y === old.y && shape.width === old.width && shape.height === old.height
      && JSON.stringify(shape.polygon) === JSON.stringify(old.polygon)) {
      // Applying a different plan can repeat the automatic location. Undo
      // should go back to the previous edit, not an identical mask.
      setWarning('')
      return
    }
    commit({ ...current, shape })
  }, [suggestion, drag])

  useEffect(() => {
    if (!points.length || locateDisabled) return
    const timer = window.setTimeout(() => {
      pointsSent.current = true
      latestLocate.current(points)
    }, 400)
    return () => window.clearTimeout(timer)
  }, [points, locateDisabled])

  function clearPoints() {
    if (points.length) setPoints([])
    if (pointsSent.current) {
      pointsSent.current = false
      onLocate([])
    }
    setWarning('')
    if (tool === 'exclude') setTool('locate')
  }
  function selectTool(t: MaskTool) {
    if (!isPointTool(t)) clearPoints()
    setWarning('')
    setTool(t)
  }
  useEffect(() => {
    if (locateDisabled && locating) selectTool('box')
  }, [locateDisabled, locating])

  function addPoint(point: LocatePoint) {
    if (locateDisabled) return
    if (points.some(p => p.x === point.x && p.y === point.y && p.exclude === point.exclude)) return
    const others = points.filter(p => p.x !== point.x || p.y !== point.y)
    if (point.exclude && !others.some(p => !p.exclude)) {
      setWarning('请先点选至少一个需要修改的目标。')
      return
    }
    if (others.length >= maxPoints) {
      setWarning('最多保留 16 个点，请清除标记后重新点选。')
      return
    }
    setWarning('')
    setPoints([...others, point])
  }

  function editShape() {
    clearPoints()
    onShapeEdit?.()
  }
  function undo(redo = false) {
    const stack = redo ? future : past
    if (!stack.length || drag) return
    editShape()
    publish({
      past: redo ? push(past, current) : past.slice(0, -1),
      current: stack[stack.length - 1],
      future: redo ? future.slice(0, -1) : push(future, current),
    })
  }
  function shortcut(e: KeyboardEvent) {
    if ((!e.metaKey && !e.ctrlKey) || e.altKey || !['y', 'z'].includes(e.key.toLowerCase())) return
    e.preventDefault()
    e.stopPropagation()
    undo(e.shiftKey || e.key.toLowerCase() === 'y')
  }

  return <section className="rt-mask" aria-label="修改范围" onKeyDown={shortcut}>
    <div className="rt-mask-bar">
      <div className="rt-mask-actions" role="group" aria-label="选区工具">
        {tools.map(([id, Icon, name, help]) => {
          const blocked = id === 'locate' && locateDisabled
          return <button key={id} type="button" aria-label={name} disabled={blocked || !!drag}
            data-help={blocked ? locateReason || '请先让 agy 分析本图，再点击目标进行识别' : help}
            aria-pressed={id === 'locate' ? locating : tool === id} onClick={() => selectTool(id)}>
            <Icon /><span>{name}</span>
          </button>
        })}
      </div>
      <div className="rt-mask-actions" role="group" aria-label="选区历史">
        <button type="button" aria-label="撤销选区操作" data-help="撤销上一次选区操作，支持 Ctrl 或 ⌘ + Z"
          disabled={!past.length || !!drag} onClick={() => undo()}><Undo2 /></button>
        <button type="button" aria-label="重做选区操作" data-help="恢复刚撤销的选区操作，支持 Ctrl 或 ⌘ + Shift + Z"
          disabled={!future.length || !!drag} onClick={() => undo(true)}><Redo2 /></button>
        <button type="button" aria-label="清空选区" data-help="清除选框和手绘，保留保护笔标记，可撤销"
          disabled={!!drag || !(current.shape || current.drawn.length || current.erased.length)}
          onClick={() => { editShape(); commit({ ...loadMask(null), protect: current.protect }) }}><Trash2 /></button>
      </div>
    </div>
    <div className="rt-mask-context">
      {brushing && <>
        <label>笔径
          <input type="range" aria-label="笔径（原图像素）" min={1} max={255} step={2} value={diameter}
            onChange={e => setDiameter(Number(e.target.value))} />
          <span>{diameter} px</span>
        </label>
        {tool === 'protect'
          ? <button type="button" data-help="取消全部保护笔标记，可撤销"
            disabled={!current.protect.length || !!drag} onClick={() => commit({ ...current, protect: [] })}>清除保护</button>
          : <span>{tool === 'paint' ? '涂出要修改的部分' : '擦除可修改区，保留保护笔标记'}</span>}
      </>}
      {locating && <>
        <button type="button" aria-pressed={tool === 'exclude'} disabled={!points.length}
          data-help="切换到排除点，标记要避开的区域。也可按住 Shift 点击"
          onClick={() => setTool(tool === 'exclude' ? 'locate' : 'exclude')}><CircleMinus />排除点</button>
        <span>{points.length ? '已标记 ' + points.length + ' 点' : '点选目标，按住 Shift 排除'}</span>
        {!!points.length && <>
          <button type="button" aria-label="重新识别" data-help="将当前点位再次发给 agy 定位，使用助手额度"
            onClick={() => { setWarning(''); setPoints([...points]) }}><RotateCcw />重试</button>
          <button type="button" aria-label="清除点位" data-help="清除全部目标点与排除点，保留当前选区"
            onClick={clearPoints}><X />清除点位</button>
        </>}
      </>}
      {tool === 'box' && <span>{draft.shape
        ? '拖动框内移位，拖边角缩放。方向键微调，按住 Shift 调大小'
        : '在图上拖出选框，或聚焦画布后按回车建立选框'}</span>}
      {tool === 'pan' && <span>滚轮缩放，按住拖动查看细节。点平移按钮返回选框。</span>}
    </div>
    {warning && <div className="rt-mask-warning" role="alert">{warning}
      <button type="button" aria-label="关闭选区提示" data-help="收起本条提示并保留当前选区" onClick={() => setWarning('')}><X /></button>
    </div>}
    <RetouchMaskSurface {...props} selection={mask} draft={draft} diameter={diameter} points={points} tool={tool}
      onTool={selectTool} onPoint={addPoint}
      onStart={box => setDrag({ box })}
      onDrag={preview => setDrag(old => preview && old ? { ...old, preview } : null)}
      onCommit={next => {
        if (next.shape !== current.shape) editShape()
        commit(next)
      }}>
      <span className="rt-mask-paint">可修改
        <span className="rt-mask-count">{selectedPixels.toLocaleString('zh-CN')} px</span>
      </span>
      <span className="rt-mask-protect">保护</span>
      {props.blend && <span className="rt-mask-blend">融合 {BLEND_RADIUS} px</span>}
      {props.focus && <span className="rt-mask-focus">聚焦范围</span>}
    </RetouchMaskSurface>
  </section>
}
