import { describe, expect, it } from 'vitest'
import type { Region, Selection } from '../types/retouch'
import {
  applyBrush, brushRuns, focusBounds, hasSelection, loadMask, maskFromDraft, renderMask, selectionBounds,
  selectionToRegion, shapeFromRegion, shapeRuns, subtract, transformShape, union, validSelection, type Runs,
} from '../lib/retouchMask'

const size = { width: 320, height: 284 }
const rect = (left: number, top: number, right: number, bottom: number): Region => ({
  box: [left / size.width, top / size.height, right / size.width, bottom / size.height],
})
const offset = (x: number, y: number) => y * size.width + x
const covers = (runs: Runs, x: number, y: number) =>
  runs.some(([start, count]) => offset(x, y) >= start && offset(x, y) < start + count)

describe('Retouch selection spans', () => {
  it('handles touching, overlapping and multi-row spans without mutating earlier snapshots', () => {
    const a: Runs = [[0, 7], [13, 1], [25, 5], [54, 7]]
    const b: Runs = [[4, 6], [10, 10], [20, 7], [54, 1], [58, 2]]
    expect(union(a, b)).toEqual([[0, 30], [54, 7]])
    expect(subtract(a, b)).toEqual([[0, 4], [27, 3], [55, 3], [60, 1]])
    expect(subtract(b, a)).toEqual([[7, 6], [14, 11]])
    expect(a[0]).toEqual([0, 7])
    const spans: Selection = { width: 10, height: 8, paint: a, protect: b }
    expect(selectionBounds(spans)).toEqual({ x: 0, y: 0, width: 10, height: 7 })
    expect(selectionBounds({ ...spans, paint: [[8, 3]], protect: [] })).toEqual({ x: 0, y: 0, width: 10, height: 2 })
    expect(selectionBounds({ ...spans, paint: [[70, 10]], protect: [[70, 9]] })).toEqual({ x: 9, y: 7, width: 1, height: 1 })
  })

  it('rejects invalid data and distinguishes an empty effective selection from a valid protection layer', () => {
    const valid: Selection = { ...size, paint: [[0, 7]], protect: [[0, 7]] }
    expect(validSelection(valid)).toBe(true)
    expect(hasSelection(valid)).toBe(false)
    expect(hasSelection(null)).toBe(false)
    expect(selectionToRegion(valid)).toBeNull()
    for (const paint of [
      [[1, 0]], [[-1, 5]], [[0.1, 6]], [[0, Number.NaN]], [[0, Infinity]], [[0, 8], [7, 2]], [[9, 1], [0, 1]],
      [[size.width * size.height, 1]], [[1, 2, 3]], Array(262_145).fill([0, 1]),
    ]) expect(validSelection({ ...valid, paint: paint as Runs })).toBe(false)
    expect(validSelection({ ...valid, width: 65_537 })).toBe(false)
    expect(validSelection({ ...valid, height: 0 })).toBe(false)
    expect(validSelection({ ...valid, width: 4096, height: 4097 })).toBe(false)
  })

  it('renders the exact 8px blend halo after protection, excluding protected pixels and avoiding row wrap', () => {
    const selection: Selection = {
      ...size,
      paint: [[offset(0, 8), 3], [offset(19, 33), 1], [offset(318, 283), 2]],
      protect: [[offset(1, 8), 2], [offset(10, 33), 2]],
    }
    const strict = new Uint32Array(size.width * size.height)
    const blend = new Uint32Array(size.width * size.height)
    renderMask(selection, false, strict)
    renderMask(selection, true, blend)
    const paintColor = strict[offset(0, 8)], protectColor = strict[offset(1, 8)], blendColor = blend[offset(8, 16)]
    expect(new Set([paintColor, protectColor, blendColor, 0]).size).toBe(4)
    expect(strict.filter(value => value === paintColor)).toHaveLength(4)
    expect(strict.filter(value => value === protectColor)).toHaveLength(4)
    expect(strict[offset(8, 16)]).toBe(0)
    expect(blend[offset(1, 8)]).toBe(protectColor)
    expect(blend[offset(11, 33)]).toBe(protectColor)
    expect(blend[offset(8, 0)]).toBe(blendColor)
    expect(blend[offset(9, 8)]).toBe(0)
    expect(blend[offset(319, 7)]).toBe(0)
    expect(blend[offset(310, 275)]).toBe(blendColor)
    expect(blend[offset(309, 275)]).toBe(0)
    expect(blend[offset(319, 283)]).toBe(paintColor)
  })

  it('distinguishes the focus context from the actual editable area, even at the image edge', () => {
    const mask = { ...size, paint: shapeRuns(size, { x: 215, y: 81, width: 36, height: 36 }), protect: [] }
    expect(selectionToRegion(mask)).toEqual(rect(215, 81, 251, 117))
    expect(focusBounds(mask)).toEqual({ x: 169, y: 35, width: 128, height: 128 })
    expect(focusBounds({ ...mask, paint: [[offset(319, 283), 1]] })).toEqual({ x: 192, y: 156, width: 128, height: 128 })
    expect(focusBounds({ ...mask, paint: [[0, 320 * 284]] })).toEqual({ x: 0, y: 0, ...size })
    expect(focusBounds({ ...mask, protect: mask.paint })).toBeNull()
  })
})

describe('Manual edits and assistant locations', () => {
  it('keeps the eye protected, erased pixels excluded and hand-drawn additions selected through a new location', () => {
    const rough = shapeFromRegion(size, rect(191, 72, 260, 142))!
    const small = shapeFromRegion(size, rect(215, 81, 251, 117))!
    const eye = { x: 196, y: 141 }, bangs = { x: 216, y: 88 }, tip = { x: 256, y: 112 }
    let draft = { ...loadMask(null), shape: rough }
    draft = { ...applyBrush(draft, 'protect', brushRuns(size, eye, eye, 29)), shape: rough }
    draft = { ...applyBrush(draft, 'erase', brushRuns(size, bangs, bangs, 11)), shape: rough }
    draft = { ...applyBrush(draft, 'paint', brushRuns(size, tip, tip, 7)), shape: small }
    const smallMask = maskFromDraft(size, draft)!
    expect(covers(smallMask.paint, 233, 99)).toBe(true)
    expect(covers(smallMask.paint, bangs.x, bangs.y)).toBe(false)
    expect(covers(smallMask.paint, tip.x, tip.y)).toBe(true)
    expect(covers(smallMask.protect, eye.x, eye.y)).toBe(true)
    const moved = maskFromDraft(size, { ...draft, shape: transformShape(small, rough) })!
    expect(covers(moved.paint, eye.x, eye.y)).toBe(true)
    expect(covers(subtract(moved.paint, moved.protect), eye.x, eye.y)).toBe(false)
    expect(covers(moved.paint, bangs.x, bangs.y)).toBe(false)
  })

  it('fills fast drags with a connected stroke, including single-pixel strokes and clipped endpoints', () => {
    const first = { x: 0, y: 0 }, last = { x: 319, y: 283 }
    const stroke = brushRuns(size, first, last, 1)
    for (let x = 0; x < 320; x++) expect(covers(stroke, x, Math.round(x * 283 / 319))).toBe(true)
    expect(brushRuns(size, first, { x: 319, y: 0 }, 3)).toEqual([[0, 640]])
    expect(brushRuns(size, last, last, 1)).toEqual([[offset(319, 283), 1]])
    expect(brushRuns(size, first, first, 3)).toEqual([[0, 2], [320, 2]])
  })

  it('agrees with point-to-segment distance for brushes drawn in either direction and clipped to image edges', () => {
    const image = { width: 17, height: 13 }
    const ends = [{ x: 0, y: 0 }, { x: 16, y: 12 }, { x: 0, y: 12 }, { x: 3, y: 6 }, { x: 8, y: 7 }]
    for (const from of ends) for (const to of ends) for (const diameter of [1, 3, 9, 255]) {
      const dx = to.x - from.x, dy = to.y - from.y
      const expected: number[] = []
      for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
        const projection = ((x - from.x) * dx + (y - from.y) * dy) / (dx * dx + dy * dy || 1)
        const t = Math.min(1, Math.max(0, projection))
        if (Math.hypot(x - from.x - t * dx, y - from.y - t * dy) <= diameter / 2) expected.push(y * image.width + x)
      }
      const actual = brushRuns(image, from, to, diameter)
      expect(actual.flatMap(([offset, n]) => Array.from({ length: n }, (_, i) => offset + i))).toEqual(expected)
    }
  })

  it('tests clicks and paints boxes and contours with the same half-open pixel centre rule', () => {
    const image = { width: 8, height: 8 }
    const region: Region = { box: [1 / 16, 1 / 16, 5 / 16, 5 / 16] }
    const polygon: Region['polygon'] = [[1 / 16, 1 / 16], [5 / 16, 1 / 16], [5 / 16, 5 / 16], [1 / 16, 5 / 16]]
    for (const candidate of [region, { ...region, polygon }]) {
      const shape = shapeFromRegion(image, candidate, [
        { x: 1 / 16, y: 1 / 16, exclude: false },
        { x: 5 / 16, y: 3 / 16, exclude: true },
        { x: 3 / 16, y: 5 / 16, exclude: true },
      ])
      expect(shapeRuns(image, shape!)).toEqual([[0, 2], [8, 2]])
    }
  })

  it('uses a concave outline over its box and checks positive and negative clicks on overlapping subjects', () => {
    const image = { width: 100, height: 100 }
    const region: Region = {
      box: [0, 0, 1, 1],
      polygon: [[0.2, 0.2], [0.8, 0.2], [0.8, 0.4], [0.4, 0.4], [0.4, 0.8], [0.2, 0.8], [0.2, 0.2]],
    }
    const point = { x: 0.6, y: 0.3, exclude: false }
    const exclude = { x: 0.6, y: 0.6, exclude: true }
    const contour = shapeFromRegion(image, region, [point, exclude])!
    expect(contour).toMatchObject({ x: 20, y: 20, width: 60, height: 60 })
    const runs = shapeRuns(image, contour)
    expect(runs[19]).toEqual([3920, 60])
    expect(runs[20]).toEqual([4020, 20])
    const moved = transformShape(contour, { x: 5, y: 5, width: 30, height: 30 })
    expect(shapeRuns(image, moved)[10]).toEqual([1505, 10])
    expect(shapeFromRegion(image, region, [{ ...point, exclude: true }])).toBeNull()
    expect(shapeFromRegion(image, region, [{ ...exclude, exclude: false }])).toBeNull()
    expect(shapeFromRegion(image, region, [{ ...point, x: Number.NaN }])).toBeNull()
  })

  it('rejects degenerate, oversized and out-of-range locations instead of silently broadening the selection', () => {
    const region: Region = { box: [0, 0, 1, 1] }
    expect(shapeFromRegion(size, { box: [0.4, 0.5, 0.4, 0.6] })).toBeNull()
    expect(shapeFromRegion(size, { box: [0.4, 0, 0.40001, 1] })).toBeNull()
    expect(shapeFromRegion(size, { box: [0, 0, 1.01, 1] })).toBeNull()
    for (const polygon of [
      [], [[0, 1], [0, 0]], [[0, 0], [0, 1], [0, 0.5]], [[0, 0], [1, 1], [1, 0], [0, 1]],
      [[0, 0], [1, 1], [-1, 0]], Array(514).fill([0.5, 0.5]),
    ]) expect(shapeFromRegion(size, { ...region, polygon: polygon as Runs })).toBeNull()
  })
})
