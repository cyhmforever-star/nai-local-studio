import { useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore, type RefObject } from 'react'
import type { ArchiveDetails, ArchiveEntry } from '../types/domain'
import { errorMessage, type StudioIpc } from './ipc'
import { computeEffectiveState } from './recipe'

// The renderer cannot cancel a native read. Drop evicted jobs before starting
// them and ignore old completions, even if the same id is selected again.
function mediaPool<T>(capacity: number, parallel: number, read: (row: ArchiveEntry) => Promise<T>) {
  const wanted = new Map<string, symbol>()
  const waiting = new Map<string, ArchiveEntry>()
  const listeners = new Set<() => void>()
  let snapshot: Record<string, T> = {}
  let running = 0

  function publish(next: Record<string, T>) {
    snapshot = next
    listeners.forEach((notify) => notify())
  }

  function drop(id: string) {
    wanted.delete(id)
    waiting.delete(id)
    if (Object.hasOwn(snapshot, id)) {
      const next = { ...snapshot }
      delete next[id]
      publish(next)
    }
  }

  function pump() {
    while (running < parallel && waiting.size) {
      const [id, row] = waiting.entries().next().value!
      waiting.delete(id)
      const ticket = wanted.get(id)
      running++
      void read(row).then((result) => {
        if (wanted.get(id) === ticket) publish({ ...snapshot, [id]: result })
      }).catch(() => {
        if (wanted.get(id) === ticket) drop(id)
      }).finally(() => {
        running--
        pump()
      })
    }
  }

  return {
    get: () => snapshot,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    retain(ids: Set<string>) {
      for (const id of wanted.keys()) if (!ids.has(id)) drop(id)
    },
    invalidate(id: string) {
      // A manual retry may evict a completed failure, never a read in flight.
      if (Object.hasOwn(snapshot, id)) drop(id)
    },
    load(row: ArchiveEntry) {
      const { id } = row
      const existing = wanted.get(id)
      if (existing) {
        wanted.delete(id)
        wanted.set(id, existing)
        return
      }
      if (wanted.size === capacity) drop(wanted.keys().next().value!)
      wanted.set(id, Symbol(id))
      waiting.set(id, row)
      pump()
    },
  }
}

export interface Inspection {
  url?: string
  details?: ArchiveDetails
  error?: string
}

async function inspect(client: StudioIpc, row: ArchiveEntry): Promise<Inspection> {
  const recipe = row.recipe
  const effective = recipe && computeEffectiveState(recipe)
  const [image, details] = await Promise.allSettled([
    client.readArchivedImageDataUrl(row.id),
    recipe && effective ? Promise.resolve({
      steps: effective.effectiveSteps, sampler: effective.effectiveSampler, scale: recipe.scale,
      prompt: recipe.prompt, negativePrompt: recipe.negativePrompt, characters: recipe.characters,
      canExportVibe: false,
    }) : client.getArchiveDetails(row.id),
  ])
  return {
    url: image.status === 'fulfilled' ? image.value : undefined,
    details: details.status === 'fulfilled' ? details.value : undefined,
    error: image.status === 'rejected' ? errorMessage(image.reason)
      : !image.value ? '未读取到原图，请重试。'
        : details.status === 'rejected' ? errorMessage(details.reason) : undefined,
  }
}

export function useArchiveMedia(client: StudioIpc, directory: string | undefined, generation: number,
  recent: ArchiveEntry[], page: ArchiveEntry[]) {
  const { thumbs, originals } = useMemo(() => ({
    thumbs: mediaPool(62, 3, (row) => client.readArchiveThumbnail(row.id)),
    originals: mediaPool(2, 2, (row) => inspect(client, row)),
  }), [client, directory, generation])
  useLayoutEffect(() => () => {
    thumbs.retain(new Set())
    originals.retain(new Set())
  }, [thumbs, originals])
  useLayoutEffect(() => {
    const ids = new Set([...recent, ...page].map((row) => row.id))
    thumbs.retain(ids)
    originals.retain(ids)
  }, [thumbs, originals, recent, page])
  const ensureImage = useCallback((row: ArchiveEntry, retry = false) => {
    if (retry) originals.invalidate(row.id)
    originals.load(row)
  }, [originals])
  return {
    thumbnails: useSyncExternalStore(thumbs.subscribe, thumbs.get),
    inspections: useSyncExternalStore(originals.subscribe, originals.get),
    ensureThumbnail: thumbs.load,
    ensureImage,
  }
}

export function useVisibleThumbnails(gridRef: RefObject<HTMLDivElement | null>,
  images: ArchiveEntry[], onEnsureThumbnail: (row: ArchiveEntry) => void) {
  // Never drain the whole page on a timer. Only visible tiles need a derivative.
  useEffect(() => {
    const grid = gridRef.current
    if (!grid || !images.length) return
    const rows = new Map(images.map((row) => [row.id, row]))
    const nodes = grid.querySelectorAll<HTMLElement>('[data-image-id]')
    const load = (node: Element) => {
      const row = rows.get(node.getAttribute('data-image-id') ?? '')
      if (row) onEnsureThumbnail(row)
    }
    if (typeof IntersectionObserver === 'function') {
      let active = true
      const observer = new IntersectionObserver((entries) => {
        if (!active) return
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          // History can grow past the 62-entry cache. Keep watching so an
          // evicted thumbnail is requested when the user scrolls back.
          load(entry.target)
        }
      }, { root: grid, rootMargin: '160px' })
      nodes.forEach((node) => observer.observe(node))
      return () => { active = false; observer.disconnect() }
    }
    const visible = () => {
      const bounds = grid.getBoundingClientRect()
      nodes.forEach((node, index) => {
        const rect = node.getBoundingClientRect()
        if (bounds.height ? rect.bottom >= bounds.top && rect.top <= bounds.bottom : index < 12) load(node)
      })
    }
    visible()
    grid.addEventListener('scroll', visible, { passive: true })
    window.addEventListener('resize', visible)
    return () => {
      grid.removeEventListener('scroll', visible)
      window.removeEventListener('resize', visible)
    }
  }, [gridRef, images, onEnsureThumbnail])
}
