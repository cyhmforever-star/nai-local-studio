import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { createPreviewIpc } from '../lib/ipc'
import { useArchiveMedia, useVisibleThumbnails } from '../lib/useArchiveMedia'
import type { ArchiveEntry } from '../types/domain'

it('微调历史超过缩略图缓存容量后，往回滚动只重读已淘汰的可见图片', async () => {
  const grid = document.createElement('div')
  const ref = { current: grid }
  const entries: ArchiveEntry[] = Array.from({ length: 63 }, (_, n) => {
    const id = String(n)
    const node = document.createElement('div')
    node.dataset.imageId = id
    grid.appendChild(node)
    return {
      id, path: id + '.png', model: 'nai-diffusion-5-full', modelHash: null, seed: n,
      width: 64, height: 64, tags: [], starred: false, isRetouch: true, createdAt: n,
      resolved: { prompt: '', negativePrompt: '', seed: n, characters: [] },
    }
  })
  const observed = new Set<Element>()
  let show!: (node: Element) => void
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (changes: { target: Element, isIntersecting: boolean }[]) => void) {
      show = target => { if (observed.has(target)) callback([{ target, isIntersecting: true }]) }
    }
    observe(node: Element) { observed.add(node) }
    unobserve(node: Element) { observed.delete(node) }
    disconnect() { observed.clear() }
  })
  try {
    const client = createPreviewIpc()
    const read = vi.spyOn(client, 'readArchiveThumbnail').mockImplementation(async (id) => 'thumb-' + id)
    const { result, unmount } = renderHook(() => {
      const { ensureThumbnail, thumbnails } = useArchiveMedia(client, '', 0, [], entries)
      useVisibleThumbnails(ref, entries, ensureThumbnail)
      return thumbnails
    })
    expect(read).not.toHaveBeenCalled()
    await act(async () => { show(grid.children[0]) })
    expect(result.current[0]).toBe('thumb-0')
    await act(async () => { for (const tile of [...grid.children].slice(1)) show(tile) })
    expect(result.current[0]).toBeUndefined()
    expect(Object.keys(result.current)).toHaveLength(62)
    await act(async () => { show(grid.children[61]); show(grid.children[0]) })
    expect(result.current[0]).toBe('thumb-0')
    expect(read).toHaveBeenCalledTimes(64)
    unmount()
    expect(observed.size).toBe(0)
  } finally {
    vi.unstubAllGlobals()
  }
})
