import { useMemo, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import { ArrowLeftRight, GitBranch, ImageOff, Loader2, RefreshCw } from 'lucide-react'
import { modelDisplayName } from '../lib/recipe'
import { BLEND_RADIUS, focusBounds, selectionBounds, subtract, type Bounds, type Runs } from '../lib/retouchMask'
import type { Inspection } from '../lib/useArchiveMedia'
import { usesGeneration } from '../lib/useRetouchDraft'
import type { RetouchChoice } from '../lib/useRetouchHistory'
import type { ArchiveEntry } from '../types/domain'
import type { RetouchVersion } from '../types/retouch'
import { RetouchMaskOverlay } from './RetouchMask'
import { actionName, emotionLabel } from './RetouchStudioTools'

export function versionName({ image, version }: RetouchChoice) {
  const name = version ? actionName(version.draft) : image.isRetouch ? '微调' : '原图'
  return name + ' · ' + image.id.slice(-6)
}

function Raster({ choice, url, mask }: { choice: RetouchChoice, url: string, mask: boolean }) {
  const draft = choice.version?.draft
  return (
    <div className="rt-raster" style={{ '--rt-ratio': choice.image.width / choice.image.height } as CSSProperties}>
      <img src={url} alt={versionName(choice)} draggable={false} />
      {mask && draft?.selection && <RetouchMaskOverlay selection={draft.selection} blend={draft.blend}
        focus={draft.tool === 'focus'} />}
    </div>
  )
}

function SplitView({ left, right, inspections, mask }: {
  left: RetouchChoice, right: RetouchChoice, inspections: Record<string, Inspection>, mask: boolean
}) {
  const [split, setSplit] = useState(50)
  const input = useRef<HTMLInputElement>(null)
  const pointer = useRef<number | null>(null)
  function move(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerId !== pointer.current) return
    const bounds = event.currentTarget.getBoundingClientRect()
    if (!bounds.width) return
    const percent = Math.round(100 * (event.clientX - bounds.left) / bounds.width)
    setSplit(Math.max(0, Math.min(100, percent)))
  }
  return (
    <div className="rt-split"
      onPointerDown={(e) => {
        if (e.button !== 0 || pointer.current !== null) return
        pointer.current = e.pointerId
        input.current?.focus({ preventScroll: true })
        e.currentTarget.setPointerCapture?.(e.pointerId)
        move(e)
        e.preventDefault()
      }}
      onPointerMove={move}
      onPointerUp={(e) => { move(e); if (pointer.current === e.pointerId) pointer.current = null }}
      onPointerCancel={() => { pointer.current = null }} onLostPointerCapture={() => { pointer.current = null }}>
      <div className="rt-split-panel" style={{ clipPath: 'inset(0 ' + (100 - split) + '% 0 0)' }}>
        <Raster choice={left} url={inspections[left.image.id].url!} mask={mask} />
      </div>
      <div className="rt-split-panel" style={{ clipPath: 'inset(0 0 0 ' + split + '%)' }}>
        <Raster choice={right} url={inspections[right.image.id].url!} mask={mask} />
      </div>
      <input ref={input} className="rt-split-slider" type="range" min="0" max="100" value={split}
        aria-label="左右拖动比较两版" aria-valuetext={versionName(left) + ' ' + split + '%，' + versionName(right) + ' ' + (100 - split) + '%'}
        onChange={(e) => setSplit(e.currentTarget.valueAsNumber)} />
      <span className="rt-divider" style={{ left: split + '%' }} aria-hidden="true"><ArrowLeftRight /></span>
      <span className="rt-stamp">{versionName(left)}</span>
      <span className="rt-stamp rt-right">{versionName(right)}</span>
    </div>
  )
}

export function RetouchStudioCompare({ left, right, options, onLeft, onEdit, inspections, onRetry, disabled }: {
  left: RetouchChoice | undefined
  right: RetouchChoice
  options: RetouchChoice[]
  onLeft: (id: string) => void
  onEdit: (image: ArchiveEntry) => void
  inspections: Record<string, Inspection>
  onRetry: (image: ArchiveEntry) => void
  disabled: boolean
}) {
  const [mask, setMask] = useState(false)
  const [sideBySide, setSideBySide] = useState(false)
  const canMask = !!left?.version?.draft.selection || !!right.version?.draft.selection
  const canSplit = !!left && !!inspections[left.image.id]?.url && !!inspections[right.image.id]?.url

  function single(choice: RetouchChoice) {
    const { image } = choice
    const media = inspections[image.id]
    return (
      <div className="rt-split-panel">
        {media?.url ? <Raster choice={choice} url={media.url} mask={mask} /> : media?.error ? (
          <div className="rt-empty">
            <ImageOff /><p role="alert">{media.error}</p>
            <button type="button" className="outline sm" data-help="重新读取这个版本的原图。"
              onClick={() => onRetry(image)}><RefreshCw />重新读取</button>
          </div>
        ) : <Loader2 className="spin" aria-label="读取图片" />}
        <span className="rt-stamp">{versionName(choice)}</span>
      </div>
    )
  }

  return (
    <section className="rt-stage rt-compare" aria-label="版本对比">
      <header className="rt-row">
        <label className="rt-reference">左侧对照
          <select value={left?.image.id ?? ''} disabled={!options.length || disabled} onChange={(e) => onLeft(e.target.value)}>
            {!left && <option value="" disabled>选择对照版本</option>}
            {options.map((choice) => (
              <option key={choice.image.id} value={choice.image.id}>{versionName(choice)}</option>
            ))}
          </select>
        </label>
        <label className="checkbox-row">
          <input type="checkbox" checked={mask && canMask} disabled={!canMask} onChange={(e) => setMask(e.target.checked)} />
          显示选区
        </label>
        <label className="checkbox-row">
          <input type="checkbox" checked={sideBySide} disabled={!left} onChange={(e) => setSideBySide(e.target.checked)} />
          并排查看
        </label>
      </header>
      <div className="rt-compare-images">
        {left && canSplit && !sideBySide ? (
          <SplitView left={left} right={right} mask={mask} inspections={inspections} />
        ) : <>{left && single(left)}{single(right)}</>}
      </div>
      <footer className="rt-row">
        {left && <button type="button" className="outline sm" disabled={disabled || !inspections[left.image.id]?.url}
          data-help="将左图设为新的修改起点，单独开始这张图的会话。"
          onClick={() => onEdit(left.image)}>从左图继续</button>}
        <span className="muted-caption">{canSplit && !sideBySide && '拖动竖线比较两版'}</span>
        <button type="button" className="primary" disabled={disabled || !inspections[right.image.id]?.url}
          data-help="以当前选中的版本为起点继续修改，原图和已保存的版本都会保留。"
          onClick={() => onEdit(right.image)}><GitBranch />从此版继续</button>
      </footer>
    </section>
  )
}

function positions(area: Bounds) {
  return '从 (' + area.x + ', ' + area.y + ') 起，' + area.width + ' × ' + area.height
}

function pixels(runs: Runs) {
  return runs.reduce((count, [, length]) => count + length, 0).toLocaleString('zh-CN') + ' 像素'
}

function parameters(image: ArchiveEntry, version?: RetouchVersion | null, media?: Inspection) {
  const draft = version?.draft
  const generation = !draft || usesGeneration(draft.tool)
  const selection = draft?.selection ?? null
  const area = selectionBounds(selection)
  const focus = draft?.tool === 'focus' && focusBounds(selection)
  const details = media?.details
  const unknown = '未知'
  const unused = '—'
  const data = {
    工具: draft ? actionName(draft) : image.isRetouch ? unknown : '原图',
    修改范围: area ? positions(area) : draft ? '整图' : unused,
    选中像素: area && selection ? pixels(subtract(selection.paint, selection.protect)) : unused,
    保护笔: area && selection ? pixels(selection.protect) : unused,
    聚焦查看范围: focus ? positions(focus) : unused,
    保护方式: area ? draft?.blend ? '自然融合 · 向外 ' + BLEND_RADIUS + ' px' : '严格保护' : unused,
    图片尺寸: image.width + ' × ' + image.height,
    模型: generation ? modelDisplayName(image.model) ?? unknown : unused,
    种子: generation ? image.seed ?? unknown : unused,
    变化幅度: draft && generation ? draft.strength : unused,
    请求张数: draft?.tool === 'variation' ? draft.count : unused,
    采样器: generation ? details?.sampler ?? unknown : unused,
    步数: generation ? details?.steps ?? unknown : unused,
    引导强度: generation ? details?.scale ?? unknown : unused,
    表情: draft?.tool === 'emotion' ? emotionLabel(draft.emotion) : unused,
    调整等级: draft && ['emotion', 'colorize'].includes(draft.tool) ? draft.defry : unused,
    分辨率提升: draft?.tool === 'upscale' ? '×' + draft.scale : unused,
    正向词: (draft?.prompt ?? image.resolved?.prompt ?? details?.prompt ?? unknown) || unused,
    反向词: (draft?.negativePrompt ?? image.resolved?.negativePrompt ?? details?.negativePrompt ?? unknown) || unused,
    角色词: generation ? (image.resolved?.characters ?? details?.characters ?? []).filter((entry) => entry.enabled)
      .map((entry) => [entry.prompt, entry.uc, entry.position && '(' + entry.position.x + ', ' + entry.position.y + ')']
        .filter(Boolean).join(' · ')).join('\n') || unused : unused,
  }
  return data
}

export function RetouchDiff({ left, right, inspections }: {
  left: RetouchChoice | undefined
  right: { image: ArchiveEntry, version: RetouchVersion }
  inspections: Record<string, Inspection>
}) {
  const leftMedia = left && inspections[left.image.id]
  const rightMedia = inspections[right.image.id]
  const before = useMemo(() => left && parameters(left.image, left.version, leftMedia), [left, leftMedia])
  const after = useMemo(() => parameters(right.image, right.version, rightMedia), [right.image, right.version, rightMedia])
  const keys = Object.keys(after) as (keyof typeof after)[]
  return (
    <details className="rt-diff">
      <summary data-help="查看当前对照图片的选区、提示词、种子和其他参数。">
        {left ? '选区与参数差异' : '查看版本参数'}
      </summary>
      <div className="rt-differences">
        {before && <div className="rt-diff-cells"><b>左图</b><b>右图</b></div>}
        {keys.map((key) => (
          <div key={key} data-changed={!!before && before[key] !== after[key]}>
            <h4>{key}</h4>
            <div className="rt-diff-cells">{before && <p>{before[key]}</p>}<p>{after[key]}</p></div>
          </div>
        ))}
      </div>
    </details>
  )
}
