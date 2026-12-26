import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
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
  return {
    thumbnails: useSyncExternalStore(thumbs.subscribe, thumbs.get),
    inspections: useSyncExternalStore(originals.subscribe, originals.get),
    ensureThumbnail: thumbs.load,
    ensureImage: originals.load,
  }
}
