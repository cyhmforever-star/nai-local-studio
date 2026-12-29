import type { LocatePoint, Region, Selection } from '../types/retouch'

export type Runs = Selection['paint']
export type Size = Pick<Selection, 'width' | 'height'>
export type Bounds = Size & { x: number; y: number }
export type Point = { x: number; y: number }

export const BLEND_RADIUS = 8
export const PAINT_ALPHA = 128
export const HALO_ALPHA = 148
const maxRuns = 262_144

export function validSize({ width, height }: Size) {
  return [width, height].every(n => Number.isInteger(n) && n > 0 && n <= 65_536)
    && width * height <= 16_777_216
}

export function validSelection(s: Selection | null): s is Selection {
  if (!s || !validSize(s)) return false
  for (const runs of [s.paint, s.protect]) {
    if (!Array.isArray(runs) || runs.length > maxRuns) return false
    let cursor = 0
    for (const run of runs) {
      if (!Array.isArray(run) || run.length !== 2) return false
      const [start, length] = run
      if (!Number.isInteger(start) || !Number.isInteger(length) || start < cursor || length < 1) return false
      cursor = start + length
      if (cursor > s.width * s.height) return false
    }
  }
  return true
}

// All ranges are half open and may cross row boundaries, including the last pixel.
function append(runs: Runs, start: number, end: number) {
  if (start >= end) return
  const last = runs.at(-1)
  if (last && last[0] + last[1] >= start) last[1] = Math.max(last[1], end - last[0])
  else runs.push([start, end - start])
}

export function union(a: Runs, b: Runs): Runs {
  if (!a.length) return b
  if (!b.length) return a
  const result: Runs = []
  let i = 0, j = 0
  while (i < a.length || j < b.length) {
    const [start, length] = j >= b.length || (i < a.length && a[i][0] <= b[j][0]) ? a[i++] : b[j++]
    append(result, start, start + length)
  }
  return result
}

export function subtract(a: Runs, b: Runs): Runs {
  if (!a.length || !b.length) return a
  const result: Runs = []
  let j = 0
  for (const [start, length] of a) {
    let cursor = start
    const end = start + length
    while (j < b.length && b[j][0] < end) {
      const [offset, count] = b[j]
      append(result, cursor, offset)
      cursor = Math.max(cursor, offset + count)
      if (offset + count > end) break
      j++
    }
    append(result, cursor, end)
  }
  return result
}

export function hasSelection(s: Selection | null): s is Selection {
  return validSelection(s) && subtract(s.paint, s.protect).length > 0
}

export function selectionBounds(s: Selection | null): Bounds | null {
  if (!validSelection(s)) return null
  const runs = subtract(s.paint, s.protect)
  if (!runs.length) return null
  let left = s.width, right = 0
  for (const [start, length] of runs) {
    const x = start % s.width
    if (x + length > s.width) {
      left = 0
      right = s.width
      break
    }
    left = Math.min(left, x)
    right = Math.max(right, x + length)
  }
  const y = Math.floor(runs[0][0] / s.width)
  const [last, length] = runs[runs.length - 1]
  return { x: left, y, width: right - left, height: Math.ceil((last + length) / s.width) - y }
}

export function selectionToRegion(s: Selection | null): Region | null {
  const rect = selectionBounds(s)
  if (!rect || !s) return null
  const { x, y, width, height } = rect
  return { box: [x / s.width, y / s.height, (x + width) / s.width, (y + height) / s.height] }
}

export function clamp(n: number, min: number, max: number) {
  return Math.max(min, Math.min(max, n))
}

/** Must agree with the desktop compositor. The crop is context, never an implicit edit mask. */
export function focusBounds(s: Selection | null): Bounds | null {
  const rect = selectionBounds(s)
  if (!rect || !s) return null
  const padding = Math.max(32, Math.ceil(Math.max(rect.width, rect.height) / 4))
  const extent = (length: number, limit: number) => Math.min(limit, Math.ceil((length + 2 * padding) / 64) * 64)
  const width = extent(rect.width, s.width)
  const height = extent(rect.height, s.height)
  return {
    x: clamp(Math.floor(rect.x + (rect.width - width) / 2), 0, s.width - width),
    y: clamp(Math.floor(rect.y + (rect.height - height) / 2), 0, s.height - height),
    width,
    height,
  }
}

/** Render at source resolution. The 8px Chebyshev expansion starts from the effective
 * selection only. Protected pixels win even when the expansion reaches them from both sides. */
export function renderMask(s: Selection, blend: boolean, pixels: Uint32Array) {
  pixels.fill(0)
  const rgba = (...bytes: number[]) => new Uint32Array(new Uint8Array(bytes).buffer)[0]
  const paint = rgba(65, 169, 255, PAINT_ALPHA)
  const protect = rgba(255, 100, 152, 157)
  const halo = rgba(255, 198, 68, HALO_ALPHA)
  const { width, height } = s
  const runs = subtract(s.paint, s.protect)
  if (blend) {
    for (const [start, length] of runs) {
      for (let cursor = start; cursor < start + length;) {
        const x = cursor % width, y = Math.floor(cursor / width)
        const count = Math.min(width - x, start + length - cursor)
        const left = Math.max(0, x - BLEND_RADIUS)
        const right = Math.min(width, x + count + BLEND_RADIUS)
        for (let row = Math.max(0, y - BLEND_RADIUS); row < Math.min(height, y + BLEND_RADIUS + 1); row++) {
          pixels.fill(halo, row * width + left, row * width + right)
        }
        cursor += count
      }
    }
  }
  for (const [start, count] of runs) pixels.fill(paint, start, start + count)
  for (const [start, count] of s.protect) pixels.fill(protect, start, start + count)
}

/** A draggable shape in image pixels. Keep brush edits separate so a fresh location
 * replaces only the assistant's shape, including when a previously erased spot is inside it. */
export interface MaskShape extends Bounds {
  polygon?: Point[]
}

export interface MaskDraft {
  shape: MaskShape | null
  drawn: Runs
  erased: Runs
  protect: Runs
}

export function loadMask(s: Selection | null): MaskDraft {
  return { shape: null, drawn: s?.paint ?? [], erased: [], protect: s?.protect ?? [] }
}

export function maskFromDraft(size: Size, draft: MaskDraft): Selection | null {
  const { shape, drawn, erased, protect } = draft
  const base = shape ? shapeRuns(size, shape) : []
  // A raster with too many spans is rejected in its entirety. Never turn a
  // truncated contour into a valid-looking mask by erasing part of it.
  const paint = base.length > maxRuns ? base : union(subtract(base, erased), drawn)
  return paint.length || protect.length ? { width: size.width, height: size.height, paint, protect } : null
}

export function shapeRuns({ width, height }: Size, shape: MaskShape): Runs {
  const runs: Runs = []
  const { polygon } = shape
  for (let row = shape.y; row < Math.min(height, shape.y + shape.height); row++) {
    if (!polygon) {
      append(runs, row * width + shape.x, row * width + shape.x + shape.width)
      continue
    }
    // Even-odd scan conversion at pixel centres. Including exactly one end of each
    // edge prevents double counting at vertices, even on concave contours.
    const y = row + 0.5
    const intersections: number[] = []
    let a = polygon[polygon.length - 1]
    for (const b of polygon) {
      if ((a.y > y) !== (b.y > y)) intersections.push(a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y))
      a = b
    }
    intersections.sort((a, b) => a - b)
    for (let i = 1; i < intersections.length; i += 2) {
      const start = clamp(Math.ceil(intersections[i - 1] - 0.5), 0, width)
      const end = clamp(Math.ceil(intersections[i] - 0.5), 0, width)
      append(runs, row * width + start, row * width + end)
    }
    if (runs.length > maxRuns) break
  }
  return runs
}

function simplePolygon(points: Point[]) {
  const orient = (a: Point, b: Point, c: Point) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
  const onEdge = (a: Point, b: Point, p: Point) => Math.abs(orient(a, b, p)) <= 1e-12
    && p.x >= Math.min(a.x, b.x) && p.x <= Math.max(a.x, b.x)
    && p.y >= Math.min(a.y, b.y) && p.y <= Math.max(a.y, b.y)
  let area = 0
  const n = points.length
  for (let i = 0; i < n; i++) {
    const a = points[i], b = points[(i + 1) % n], next = points[(i + 2) % n]
    if ((a.x === b.x && a.y === b.y) || onEdge(a, b, next) || onEdge(b, next, a)) return false
    area += a.x * b.y - a.y * b.x
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue
      const c = points[j], d = points[(j + 1) % n]
      if (Math.max(a.x, b.x) < Math.min(c.x, d.x) || Math.max(c.x, d.x) < Math.min(a.x, b.x)
        || Math.max(a.y, b.y) < Math.min(c.y, d.y) || Math.max(c.y, d.y) < Math.min(a.y, b.y)) continue
      if ((orient(a, b, c) * orient(a, b, d) < 0 && orient(c, d, a) * orient(c, d, b) < 0)
        || onEdge(a, b, c) || onEdge(a, b, d) || onEdge(c, d, a) || onEdge(c, d, b)) return false
    }
  }
  return Math.abs(area) > 1e-12
}

export function shapeFromRegion(size: Size, region: Region, points: LocatePoint[] = []): MaskShape | null {
  const unit = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1
  const { width, height } = size
  const { box, polygon } = region
  if (!validSize(size) || !Array.isArray(box) || box.length !== 4 || !box.every(unit)
    || box[0] >= box[2] || box[1] >= box[3]) return null
  let vertices: Point[] | undefined
  if (polygon != null) {
    if (!Array.isArray(polygon) || polygon.length < 3 || polygon.length > 513
      || polygon.some(p => !Array.isArray(p) || p.length !== 2 || !p.every(unit))) return null
    vertices = polygon.map(([x, y]) => ({ x, y }))
    if (vertices[0].x === vertices.at(-1)?.x && vertices[0].y === vertices.at(-1)?.y) vertices.pop()
    if (vertices.length < 3 || vertices.length > 512 || !simplePolygon(vertices)) return null
    vertices = vertices.map(({ x, y }) => ({ x: x * width, y: y * height }))
  }
  const xs = vertices?.map(p => p.x) ?? [box[0] * width, box[2] * width]
  const ys = vertices?.map(p => p.y) ?? [box[1] * height, box[3] * height]
  const edge = (n: number) => Math.ceil(n - 0.5)
  const lower = vertices ? Math.floor : edge
  const upper = vertices ? Math.ceil : edge
  const x = lower(Math.min(...xs)), y = lower(Math.min(...ys))
  const shape = { x, y, width: upper(Math.max(...xs)) - x, height: upper(Math.max(...ys)) - y, polygon: vertices }
  if (shape.width < 1 || shape.height < 1) return null
  const runs = shapeRuns(size, shape)
  if (!runs.length || runs.length > maxRuns) return null
  for (const p of points) {
    if (!unit(p.x) || !unit(p.y)) return null
    const offset = Math.min(height - 1, Math.floor(p.y * height)) * width + Math.min(width - 1, Math.floor(p.x * width))
    if (runs.some(([start, count]) => start <= offset && offset < start + count) === p.exclude) return null
  }
  return shape
}

export function transformShape(shape: MaskShape, bounds: Bounds): MaskShape {
  const polygon = shape.polygon?.map(p => ({
    x: bounds.x + (p.x - shape.x) * bounds.width / shape.width,
    y: bounds.y + (p.y - shape.y) * bounds.height / shape.height,
  }))
  return { ...bounds, polygon }
}

/** Rasterize a swept circular brush directly to scanline spans. Fast drags produce
 * connected strokes even if the platform delivers only the two endpoints. */
export function brushRuns({ width, height }: Size, from: Point, to: Point, diameter: number): Runs {
  const result: Runs = []
  const radius = diameter / 2
  const dx = to.x - from.x, dy = to.y - from.y
  const length = Math.hypot(dx, dy)
  const first = Math.max(0, Math.ceil(Math.min(from.y, to.y) - radius))
  const last = Math.min(height - 1, Math.floor(Math.max(from.y, to.y) + radius))
  for (let y = first; y <= last; y++) {
    let left = width, right = -1
    for (const p of [from, to]) {
      const distance = Math.abs(y - p.y)
      if (distance > radius) continue
      const span = Math.sqrt(radius ** 2 - distance ** 2)
      left = Math.min(left, p.x - span)
      right = Math.max(right, p.x + span)
    }
    if (dy) {
      for (const sign of [-1, 1]) {
        const offset = sign * radius / length
        const t = (y - from.y - dx * offset) / dy
        if (t < 0 || t > 1) continue
        const x = from.x + t * dx - dy * offset
        left = Math.min(left, x)
        right = Math.max(right, x)
      }
    }
    append(result, y * width + Math.max(0, Math.ceil(left)), y * width + Math.min(width, Math.floor(right) + 1))
  }
  return result
}

export type BrushTool = 'paint' | 'erase' | 'protect'

export function applyBrush(draft: MaskDraft, tool: BrushTool, stroke: Runs): MaskDraft {
  if (tool === 'protect') return { ...draft, protect: union(draft.protect, stroke) }
  if (tool === 'erase') return { ...draft, drawn: subtract(draft.drawn, stroke), erased: union(draft.erased, stroke) }
  return { ...draft, drawn: union(draft.drawn, stroke), erased: subtract(draft.erased, stroke) }
}
