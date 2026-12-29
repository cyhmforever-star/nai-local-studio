import { useEffect, useMemo, useRef, useState } from 'react'
import type { ArchiveEntry } from '../types/domain'
import type { RetouchIpc, RetouchVersion } from '../types/retouch'
import { errorMessage } from './ipc'

export interface RetouchChoice {
  image: ArchiveEntry
  version?: RetouchVersion | null
}

const pageSize = 30

// Keep every response together, including the variants straddling a page
// boundary. A single archive query accepts at most 100 rows.
async function readVersions(ipc: RetouchIpc, root: string | null, offset: number, count: number, active: () => boolean) {
  const rows: RetouchVersion[] = []
  while (rows.length <= count && active()) {
    const limit = Math.min(100, count + 1 - rows.length)
    const page = await ipc.history(root, limit, offset + rows.length)
    rows.push(...page)
    if (page.length < limit) break
  }
  const next = rows[count]
  if (!next) return { rows, more: false }
  const split = rows.findIndex((row) => row.groupId === next.groupId)
  return { rows: rows.slice(0, split > 0 ? split : count), more: true }
}

export function useRetouchHistory(ipc: RetouchIpc, source: ArchiveEntry | null, revision: string) {
  const [all, setAll] = useState(!source)
  const [rows, setRows] = useState<RetouchVersion[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [cleanupWarning, setCleanupWarning] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  const [retryCount, setRetryCount] = useState(0)
  const [rightId, setRightId] = useState('')
  const [leftId, setLeftId] = useState('')
  const [checked, setChecked] = useState<string[]>([])
  const [pending, setPending] = useState<{
    versions: RetouchVersion[], revision: string, source: ArchiveEntry | null
  } | null>(null)
  const rootId = useRef<string | null>(null)
  const depth = useRef(pageSize)
  const lock = useRef(false)
  const serial = useRef(0)

  useEffect(() => {
    const ticket = ++serial.current
    if (!lock.current) setPending(null)
    setLoading(true)
    setError('')
    async function read() {
      const info = !all && source?.isRetouch ? await ipc.version(source.id) : null
      const root = all ? null : info?.rootId ?? source?.id ?? null
      if (ticket !== serial.current) return
      const versions = await readVersions(ipc, root, 0, depth.current, () => ticket === serial.current)
      if (ticket !== serial.current) return
      rootId.current = root
      setRows(versions.rows)
      setMore(versions.more)
      const available = new Set(versions.rows.map(({ image }) => image.id))
      setChecked((old) => old.filter((id) => available.has(id)))
    }
    void read().catch((err) => {
      if (ticket === serial.current) setError(errorMessage(err))
    }).finally(() => {
      if (ticket === serial.current) setLoading(false)
    })
    return () => { serial.current++ }
  }, [ipc, source, all, revision, retryCount])

  const right = rows.find(({ image }) => image.id === rightId) ?? rows[0]
  const selected = checked.length ? rows.filter(({ image }) => checked.includes(image.id)) : right ? [right] : []
  const add = selected.filter((row) => !row.inGallery)
  const remove = selected.filter((row) => row.inGallery)
  const disabled = loading || busy
  const includesSource = selected.some(({ image }) => image.id === source?.id)
  // Bind confirmation to the actual versions the user saw. An incoming
  // result can change the default (first) version while the dialog is open.
  const confirmedSelection = pending && pending.revision === revision && pending.source === source
    && pending.versions.length === selected.length && pending.versions.every((row, i) => row === selected[i])
  const deletion = pending && (busy || (confirmedSelection && !loading)) ? pending.versions : null

  async function run(action: (current: () => boolean) => Promise<void>) {
    if (lock.current || loading) return
    lock.current = true
    setBusy(true)
    setNotice('')
    setCleanupWarning(null)
    setError('')
    const ticket = serial.current
    const current = () => ticket === serial.current
    try {
      await action(current)
    } catch (err) {
      if (current() || deletion) setError(errorMessage(err))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }

  function loadMore() {
    void run(async (current) => {
      const page = await readVersions(ipc, rootId.current, rows.length, pageSize, current)
      if (!current()) return
      const loaded = new Set(rows.map(({ image }) => image.id))
      depth.current += pageSize
      setRows([...rows, ...page.rows.filter(({ image }) => !loaded.has(image.id))])
      setMore(page.more)
    })
  }

  function move(inGallery: boolean, onGalleryChange: () => void) {
    const ids = (inGallery ? add : remove).map(({ image }) => image.id)
    if (!ids.length) return
    void run(async (current) => {
      await ipc.setGallery(ids, inGallery)
      onGalleryChange()
      if (!current()) {
        setRetryCount((n) => n + 1)
        return
      }
      setRows((old) => old.map((row) => ids.includes(row.image.id) ? { ...row, inGallery } : row))
      setChecked([])
      setNotice(ids.length + (inGallery ? ' 张已加入主图库。' : ' 张已移回微调历史，文件仍保留。'))
    })
  }

  function requestDelete() {
    if (!disabled && selected.length && !includesSource) setPending({ versions: selected, revision, source })
  }

  function confirmDelete(onGalleryChange: (deleted: string[]) => void) {
    if (disabled || !deletion || includesSource) return
    const ids = deletion.map(({ image }) => image.id)
    const removed = new Set(ids)
    void run(async () => {
      try {
        const warning = await ipc.deleteVersions(ids)
        // Drop all links to the deleted images even if an unrelated queue
        // update raced this request or reloading the next page fails.
        setRows((old) => old.filter(({ image }) => !removed.has(image.id)))
        setChecked((old) => old.filter((id) => !removed.has(id)))
        setLeftId((old) => removed.has(old) ? '' : old)
        if (right && removed.has(right.image.id)) {
          const index = rows.indexOf(right)
          const adjacent = rows.slice(index + 1).find(({ image }) => !removed.has(image.id))
            ?? rows.slice(0, index).reverse().find(({ image }) => !removed.has(image.id))
          setRightId(adjacent?.image.id ?? '')
        }
        if (warning) setCleanupWarning(warning)
        else setNotice('已删除 ' + ids.length + ' 张微调图像。')
        setRetryCount((n) => n + 1)
        onGalleryChange(ids)
      } finally {
        setPending(null)
      }
    })
  }

  function pick(id: string) {
    if (leftId === id) setLeftId(right?.image.id ?? '')
    setRightId(id)
    setNotice('')
  }

  function check(id: string) {
    setChecked((old) => old.includes(id) ? old.filter((item) => item !== id) : [...old, id])
    setNotice('')
  }

  function toggleAll() {
    depth.current = pageSize
    setRows([])
    setMore(false)
    setRightId('')
    setLeftId('')
    setChecked([])
    setNotice('')
    setAll(!all)
  }

  return {
    all, toggleAll, rows, more, loading, disabled, error, notice, loadMore, retry: () => setRetryCount((n) => n + 1),
    checked, check, add, remove, move, leftId, setLeftId, right, pick,
    deletion, includesSource, busy, cleanupWarning, requestDelete, confirmDelete,
    cancelDelete: () => { if (!lock.current) setPending(null) },
  }
}

// Never borrow the selected canvas, another branch or the active recipe as a
// missing original. The edited versions remain available on their own.
export function useRetouchChoices(ipc: RetouchIpc, source: ArchiveEntry | null, rows: RetouchVersion[],
  right: RetouchVersion | undefined, leftId: string) {
  const [extra, setExtra] = useState<{ rootId: string, sourceId: string, images: RetouchChoice[], rows: RetouchVersion[] }>()
  const rootId = right?.rootId
  const sourceId = right?.sourceId
  const choices = useMemo(() => {
    const result = new Map<string, RetouchChoice>()
    if (extra?.rows === rows && extra.rootId === rootId && extra.sourceId === sourceId) {
      for (const choice of extra?.images ?? []) result.set(choice.image.id, choice)
    }
    if (source && !source.isRetouch) result.set(source.id, { image: source })
    for (const row of rows) result.set(row.image.id, { image: row.image, version: row })
    return result
  }, [rows, source, rootId, sourceId, extra])

  useEffect(() => {
    if (!rootId || !sourceId) return
    let active = true
    const ids = new Set([rootId, sourceId])
    if (source) ids.delete(source.id)
    for (const row of rows) ids.delete(row.image.id)
    const images: RetouchChoice[] = []
    if (source?.isRetouch && !rows.some((row) => row.image.id === source.id)) ids.add(source.id)
    void Promise.all([...ids].map(async (id) => {
      try {
        const image = await ipc.source(id)
        const version = image.isRetouch ? await ipc.version(id) : null
        images.push({ image, version })
      } catch { /* The underlying file or archive entry may have been removed. */ }
    })).then(() => {
      if (active) setExtra({ rootId, sourceId, images, rows })
    })
    return () => { active = false }
  }, [ipc, source, rootId, sourceId, rows])

  const options = [...choices.values()].filter(({ image }) => image.id !== right?.image.id)
  const left = options.find(({ image }) => image.id === leftId)
    ?? options.find(({ image }) => image.id === sourceId)
    ?? options.find(({ image }) => image.id === rootId)
    ?? options.find(({ version }) => version?.rootId === rootId)
  const missing = !!rootId && extra?.rows === rows && extra.rootId === rootId && extra.sourceId === sourceId && !choices.has(rootId)
  return { choices, options, left, missing }
}
