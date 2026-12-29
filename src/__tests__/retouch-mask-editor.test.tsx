import { StrictMode, useState } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RetouchMask, RetouchMaskOverlay } from '../components/RetouchMask'
import { hasSelection, selectionBounds, subtract } from '../lib/retouchMask'
import type { LocatePoint, Region, Selection } from '../types/retouch'

const initial: Region = { box: [0.2, 0.2, 0.6, 0.5] }
const source = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>'
const area = () => screen.getByRole('group', { name: '选区画布' })
const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms))
const pointer = (x: number, y: number, shiftKey = false) => ({
  pointerId: 7, button: 0, clientX: 100 + 2 * x, clientY: 50 + 2 * y, shiftKey,
})
function stroke(from: [number, number], to = from, target: Element = area()) {
  fireEvent.pointerDown(target, pointer(...from))
  fireEvent.pointerMove(area(), pointer(...to))
  fireEvent.pointerUp(area(), pointer(...to))
}
function setup(suggestion: Region | null = initial) {
  const changed = vi.fn<(mask: Selection | null) => void>()
  const locate = vi.fn<(points: LocatePoint[]) => void>()
  const manual = vi.fn()
  function Sample({ id, region, disabled }: { id: string; region: Region | null; disabled: boolean }) {
    const [mask, set] = useState<Selection | null>(null)
    return <RetouchMask imageId={id} width={100} height={100} src={source}
      focus blend selection={mask} suggestion={region}
      onChange={next => { changed(next); set(next) }} onLocate={locate} onShapeEdit={manual}
      locateDisabled={disabled} locateReason="请先分析本图" />
  }
  const view = (region: Region | null, id = 'one', disabled = false) =>
    <StrictMode><Sample key={id} id={id} region={region} disabled={disabled} /></StrictMode>
  const { rerender } = render(view(suggestion))
  const rect = vi.spyOn(area(), 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 50, 200, 200))
  const last = () => changed.mock.calls.at(-1)?.[0] ?? null
  return { changed, locate, manual, rect, last,
    update: (region: Region | null, id = 'one', disabled = false) => rerender(view(region, id, disabled)) }
}

afterEach(() => { vi.useRealTimers() })

describe('Retouch mask editor', () => {
  it('covers long source images with exact, adjacent tiles instead of an oversized blank canvas', () => {
    const wide: Selection = { width: 65_536, height: 12, paint: [[16_383, 2]], protect: [] }
    const { container, rerender } = render(<RetouchMaskOverlay selection={wide} blend />)
    const tiles = () => Array.from(container.querySelectorAll('canvas'))
    expect(tiles().map(tile => tile.style.left)).toEqual(['0%', '25%', '50%', '75%'])
    expect(tiles().map(tile => tile.width)).toEqual([16_384, 16_384, 16_384, 16_384])
    rerender(<RetouchMaskOverlay selection={{ ...wide, width: 12, height: 32_769 }} blend={false} />)
    expect(tiles().map(tile => tile.height)).toEqual([16_384, 16_384, 1])
    rerender(<RetouchMaskOverlay selection={null} blend={false} />)
    expect(tiles()).toHaveLength(0)
  })

  it('preserves a draggable initial box under Strict Mode, resizes and moves it, and restores snapshots locally', () => {
    const { changed, locate, manual, last } = setup()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(selectionBounds(last())).toEqual({ x: 20, y: 20, width: 40, height: 30 })
    expect(screen.getByRole('img', { name: '聚焦查看范围' })).toBeInTheDocument()
    expect(screen.getByText('融合 8 px')).toBeInTheDocument()
    expect(button('撤销选区操作')).toBeEnabled()
    const handle = area().querySelector('[data-handle="se"]')!
    fireEvent.pointerDown(handle, pointer(60, 50))
    fireEvent.pointerMove(area(), pointer(50, 40))
    expect(changed).toHaveBeenCalledTimes(1)
    fireEvent.pointerUp(area(), pointer(45, 40))
    expect(selectionBounds(last())).toEqual({ x: 20, y: 20, width: 25, height: 20 })
    stroke([25, 25], [90, 95], area().querySelector('[data-handle="move"]')!)
    expect(selectionBounds(last())).toEqual({ x: 75, y: 80, width: 25, height: 20 })
    expect(manual).toHaveBeenCalledTimes(2)
    click('撤销选区操作')
    expect(selectionBounds(last())).toEqual({ x: 20, y: 20, width: 25, height: 20 })
    fireEvent.keyDown(area(), { key: 'z', metaKey: true, shiftKey: true })
    expect(selectionBounds(last())).toEqual({ x: 75, y: 80, width: 25, height: 20 })
    click('隐藏范围')
    expect(screen.queryByRole('img', { name: '聚焦查看范围' })).toBeNull()
    expect(screen.getByText('正在查看原图')).toBeInTheDocument()
    expect(locate).not.toHaveBeenCalled()
  })

  it('allows keyboard box placement and nudging, with reversible clearing and no assistant request', () => {
    const { last, locate } = setup(null)
    fireEvent.keyDown(area(), { key: 'Enter' })
    expect(selectionBounds(last())).toEqual({ x: 37, y: 37, width: 26, height: 26 })
    fireEvent.keyDown(area(), { key: 'ArrowRight' })
    fireEvent.keyDown(area(), { key: 'ArrowUp', shiftKey: true })
    expect(selectionBounds(last())).toEqual({ x: 38, y: 37, width: 26, height: 25 })
    click('清空选区')
    expect(last()).toBeNull()
    fireEvent.keyDown(area(), { key: 'z', ctrlKey: true })
    expect(selectionBounds(last())).toEqual({ x: 38, y: 37, width: 26, height: 25 })
    click('重做选区操作')
    expect(last()).toBeNull()
    expect(locate).not.toHaveBeenCalled()
  })

  it('does not insert duplicate undo steps when several assistant plans suggest the same outline', () => {
    const first: Region = { ...initial, polygon: [[0.2, 0.2], [0.6, 0.2], [0.2, 0.5]] }
    const { changed, last, update } = setup(first)
    update({ ...first })
    expect(changed).toHaveBeenCalledTimes(1)
    update({ ...initial, polygon: [[0.2, 0.2], [0.6, 0.2], [0.6, 0.5]] })
    expect(changed).toHaveBeenCalledTimes(2)
    click('撤销选区操作')
    expect(last()).toEqual(changed.mock.calls[0][0])
    click('撤销选区操作')
    expect(last()).toBeNull()
  })

  it('uses the first interaction in original view to restore marks without editing the hidden selection', () => {
    const { changed, manual } = setup()
    click('隐藏范围')
    fireEvent.keyDown(area(), { key: 'ArrowDown' })
    expect(button('隐藏范围')).toHaveAttribute('aria-pressed', 'false')
    click('隐藏范围')
    click('保护笔')
    stroke([30, 30], [45, 35])
    expect(button('隐藏范围')).toHaveAttribute('aria-pressed', 'false')
    expect(changed).toHaveBeenCalledTimes(1)
    expect(manual).not.toHaveBeenCalled()
  })

  it('keeps protection through an erase, a new assistant region and clearing the selection', () => {
    const { last, update, locate } = setup()
    click('保护笔')
    fireEvent.change(screen.getByRole('slider'), { target: { value: '1' } })
    stroke([30, 30], [35, 30])
    expect(last()?.protect).toEqual([[3030, 6]])
    click('橡皮')
    stroke([29, 30], [36, 30])
    click('画笔')
    stroke([31, 30], [34, 30])
    stroke([2, 2])
    update({ box: [0.25, 0.25, 0.8, 0.8] })
    const result = last()!
    expect(result.protect).toEqual([[3030, 6]])
    expect(result.paint[0]).toEqual([202, 1])
    expect(subtract(result.paint, result.protect)).toContainEqual([3025, 4])
    expect(subtract(result.paint, result.protect)).toContainEqual([3037, 43])
    click('清空选区')
    expect(hasSelection(last())).toBe(false)
    expect(last()?.protect).toEqual([[3030, 6]])
    click('保护笔')
    click('清除保护')
    expect(last()).toBeNull()
    click('撤销选区操作')
    expect(last()?.protect).toEqual([[3030, 6]])
    expect(locate).not.toHaveBeenCalled()
  })

  it('debounces target and exclusion clicks on a zoomed image, validates both, and preserves a failed draft', () => {
    vi.useFakeTimers()
    const { locate, rect, update, last } = setup()
    click('点击识别')
    click('放大画布')
    expect(button('适应画布')).toHaveTextContent('150%')
    rect.mockReturnValue(new DOMRect(-50, -100, 300, 300))
    fireEvent.pointerDown(area(), { ...pointer(0, 0), clientX: 25, clientY: -10 })
    advance(399)
    expect(locate).not.toHaveBeenCalled()
    fireEvent.pointerDown(area(), { ...pointer(0, 0, true), clientX: 130, clientY: 50 })
    advance(399)
    expect(locate).not.toHaveBeenCalled()
    advance(1)
    expect(locate).toHaveBeenCalledExactlyOnceWith([
      { x: 0.255, y: 0.305, exclude: false }, { x: 0.605, y: 0.505, exclude: true },
    ])
    const prev = last()
    update({ box: [0.2, 0.1, 0.8, 0.8] })
    expect(screen.getByRole('alert')).toHaveTextContent('已保留原选区')
    expect(last()).toBe(prev)
    update({ box: [0.3, 0.2, 0.5, 0.5] })
    expect(last()).toBe(prev)
    update({ box: [0.2, 0.2, 0.4, 0.4] })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(selectionBounds(last())).toEqual({ x: 20, y: 20, width: 20, height: 20 })
    click('清除点位')
    expect(locate).toHaveBeenLastCalledWith([])
    expect(selectionBounds(last())).toEqual({ x: 20, y: 20, width: 20, height: 20 })
  })

  it('does not issue delayed point requests after changing images or losing the assistant', () => {
    vi.useFakeTimers()
    const { locate, update } = setup(null)
    click('点击识别')
    fireEvent.pointerDown(area(), pointer(20, 20, true))
    expect(screen.getByRole('alert')).toHaveTextContent('请先点选')
    fireEvent.pointerDown(area(), pointer(25, 25))
    update(null, 'two', true)
    advance(500)
    expect(locate).not.toHaveBeenCalled()
    expect(button('点击识别')).toBeDisabled()
    expect(button('点击识别')).toHaveAttribute('data-help', '请先分析本图')
    expect(button('选框')).toHaveAttribute('aria-pressed', 'true')
    expect(button('画笔')).toBeEnabled()
    expect(button('保护笔')).toBeEnabled()
  })

  it('drops pending point requests on manual takeover, deduplicates same-pixel clicks and permits explicit retry', () => {
    vi.useFakeTimers()
    const { locate } = setup(null)
    click('点击识别')
    fireEvent.pointerDown(area(), pointer(16, 20))
    advance(399)
    click('画笔')
    advance(1)
    expect(locate).not.toHaveBeenCalled()
    click('点击识别')
    fireEvent.pointerDown(area(), pointer(16, 20))
    click('排除点')
    fireEvent.pointerDown(area(), pointer(10, 5))
    advance(400)
    fireEvent.pointerDown(area(), pointer(10, 5))
    advance(400)
    const points = [{ x: 0.165, y: 0.205, exclude: false }, { x: 0.105, y: 0.055, exclude: true }]
    expect(locate).toHaveBeenCalledExactlyOnceWith(points)
    click('重新识别')
    advance(400)
    expect(locate).toHaveBeenNthCalledWith(2, points)
  })

  it('discards a late automatic box during a manual drag and cancels an interrupted gesture', () => {
    const { changed, update, last } = setup(null)
    fireEvent.pointerDown(area(), pointer(45, 55))
    fireEvent.pointerMove(area(), pointer(65, 75))
    update(initial)
    fireEvent.pointerUp(area(), pointer(65, 75))
    expect(changed).toHaveBeenCalledTimes(1)
    expect(selectionBounds(last())).toEqual({ x: 45, y: 55, width: 20, height: 20 })
    fireEvent.pointerDown(area(), pointer(6, 7))
    fireEvent.pointerMove(area(), pointer(70, 80))
    fireEvent.pointerCancel(area(), pointer(70, 80))
    fireEvent.pointerUp(area(), pointer(70, 80))
    expect(changed).toHaveBeenCalledTimes(1)
    expect(button('撤销选区操作')).toBeEnabled()
    expect(selectionBounds(last())).toEqual({ x: 45, y: 55, width: 20, height: 20 })
  })

  it('incorporates an in-flight reply after a manual stroke without dropping that stroke', () => {
    const { update, last } = setup(null)
    click('画笔')
    fireEvent.change(screen.getByRole('slider'), { target: { value: '1' } })
    fireEvent.pointerDown(area(), pointer(3, 3))
    update(initial)
    fireEvent.pointerUp(area(), pointer(9, 3))
    expect(last()?.paint[0]).toEqual([303, 7])
    expect(selectionBounds(last())).toEqual({ x: 3, y: 3, width: 57, height: 47 })
  })
})
