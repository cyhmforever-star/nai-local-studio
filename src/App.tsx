import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import { FileUp, Monitor } from 'lucide-react'
import {
  CenterStage,
  type ReverseImportNotice,
} from './components/CenterStage'
import { ALL_FIELDS, applyImport, readImport, type ReverseImportSelection } from './lib/importRecipe'
import { useArchiveMedia } from './lib/useArchiveMedia'
import { useAppUpdate } from './lib/useAppUpdate'
import { PRICE_DEBOUNCE_MS, useCostRecipe } from './lib/useCostRecipe'
import { GalleryView } from './components/GalleryView'
import { GuardrailModal } from './components/GuardrailModal'
import { LeftInspector } from './components/LeftInspector'
import type { QueueView } from './components/QueuePanel'
import { RightInspector, type RightTab } from './components/RightInspector'
import { Topbar, type View } from './components/Topbar'
import { VaultModal } from './components/VaultModal'
import { XySweepModal } from './components/XySweepModal'
import {
  errorMessage,
  ipc,
  type StudioIpc,
} from './lib/ipc'
import {
  createDefaultRecipe,
  fileToBase64,
  isV5Model,
  MAX_REFERENCES,
} from './lib/recipe'
import type {
  ArchiveEntry,
  BootstrapState,
  CharacterCard,
  CharacterPrompt,
  CostEstimate,
  DenoisingFrame,
  GenerationRecipe,
  QueueRow,
  Snippet,
  StudioError,
  StudioSettings,
  Wildcard,
  XySweepSpec,
} from './types/domain'

type Operation = 'token' | 'refresh' | 'settings'

interface PendingGuardrailAction {
  estimate: CostEstimate
  title: string
  executeWithToken: (allowPaidSpendToken: string | null) => Promise<void>
}

export default function App({ client = ipc }: { client?: StudioIpc }) {
  const [state, setState] = useState<BootstrapState | null>(null)
  const [view, setView] = useState<View>('workbench')
  const [modal, setModal] = useState(false)
  const appUpdate = useAppUpdate(client)
  const [xyModalOpen, setXyModalOpen] = useState(false)
  const [rightTab, setRightTab] = useState<RightTab>('prompts')
  const [operation, setOperation] = useState<Operation | null>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  // Workbench recipe & live studio state
  const [recipe, setRecipe] = useState<GenerationRecipe>(() => createDefaultRecipe())
  const [batchCount, setBatchCount] = useState(1)
  const [costEstimate, setCostEstimate] = useState<CostEstimate | null>(null)
  const [estimateError, setEstimateError] = useState('')
  const [queue, setQueue] = useState<QueueRow[]>([])
  const [queueRead, setQueueRead] = useState<QueueView['status']>('loading')
  const [liveFrame, setLiveFrame] = useState<DenoisingFrame | null>(null)
  const [snippets, setSnippets] = useState<Snippet[]>([])
  const [characterCards, setCharacterCards] = useState<CharacterCard[]>([])
  const [wildcards, setWildcards] = useState<Wildcard[]>([])
  // Keep Workbench recent outputs isolated from Gallery filtered queries
  const [archivedImages, setArchivedImages] = useState<ArchiveEntry[]>([])
  const [galleryImages, setGalleryImages] = useState<ArchiveEntry[]>([])
  const [archiveRevision, setArchiveRevision] = useState(0)
  const [mediaGeneration, setMediaGeneration] = useState(0)
  const [activeImageId, setActiveImageId] = useState<string | null>(null)
  const [importNotice, setImportNotice] = useState<ReverseImportNotice | null>(null)
  const [pendingGuardrail, setPendingGuardrail] = useState<PendingGuardrailAction | null>(null)
  const [dragOverlay, setDragOverlay] = useState(false)

  const queueRevision = useRef(0)
  const recentRevision = useRef(0)
  const submitting = useRef(false)
  const dragDepthRef = useRef(0)
  const importing = useRef(false)
  const promptInserterRef = useRef<((token: string) => void) | null>(null)
  const restoreRevision = useRef(0)
  const importBackupRef = useRef<{
    before: GenerationRecipe
    imported: GenerationRecipe
  } | null>(null)

  function patch(changes: Partial<BootstrapState>) {
    setState((current) => current && { ...current, ...changes })
  }

  const handleRegisterInserter = useCallback((fn: (token: string) => void) => {
    promptInserterRef.current = fn
    return () => {
      if (promptInserterRef.current === fn) {
        promptInserterRef.current = null
      }
    }
  }, [])

  const archiveDir = state?.settings.archiveDir
  const { thumbnails, inspections, ensureThumbnail, ensureImage } = useArchiveMedia(
    client, archiveDir, mediaGeneration, archivedImages, galleryImages,
  )
  const activeImage = archivedImages.find((img) => img.id === activeImageId) ?? archivedImages[0] ?? null
  const inspection = activeImage && inspections[activeImage.id]

  useEffect(() => {
    if (view !== 'workbench') return
    if (galleryImages.length) setGalleryImages([])
    if (activeImage) ensureImage(activeImage)
    archivedImages.slice(0, 12).forEach(ensureThumbnail)
  }, [view, activeImage, archivedImages, galleryImages.length, ensureImage, ensureThumbnail])

  useEffect(() => {
    if (archiveDir === undefined) return
    let active = true
    const snapshot = recentRevision.current
    void client.listArchivedImages({ limit: 12, offset: 0 }).then((items) => {
      if (active && snapshot === recentRevision.current) setArchivedImages(items.slice(0, 12))
    }).catch((err) => {
      if (active && snapshot === recentRevision.current) setError(errorMessage(err))
    })
    return () => { active = false }
  }, [client, archiveDir, archiveRevision])

  const readQueue = useCallback(async () => {
    const revision = ++queueRevision.current
    setQueueRead('loading')
    try {
      const items = await client.listQueue()
      if (revision !== queueRevision.current) return
      setQueue(items)
      setQueueRead('ready')
    } catch {
      if (revision === queueRevision.current) setQueueRead('failed')
    }
  }, [client])

  // Primary bootstrap + live event subscriptions
  useEffect(() => {
    let active = true
    const initialRevision = queueRevision.current

    const unlisteners: Promise<(() => void) | undefined>[] = [
      client.listen('AccountUpdated', (account) => {
        if (active) patch({ account })
      }).catch(() => {
        if (active) setError('无法监听账户变化，请手动刷新订阅。')
        return undefined
      }),
      client.listen('DenoisingFrame', (frame) => {
        if (active) setLiveFrame(frame)
      }).catch(() => undefined),
      client.listen('QueueUpdated', (items) => {
        if (!active) return
        queueRevision.current += 1
        setQueue(items)
        setQueueRead('ready')
        const anyRunning = items.some((i) => i.status === 'Running')
        if (!anyRunning) {
          setLiveFrame(null)
        }
      }).catch(() => undefined),
      client.listen('ArchiveIndexed', (id) => {
        if (!active) return
        invalidateArchive()
        setActiveImageId(id)
        setLiveFrame(null)
      }).catch(() => undefined),
    ]

    async function load() {
      setError('')
      try {
        const initial = await client.getBootstrapState()
        if (!active) return
        setState(initial)
        setRecipe((prev) =>
          prev.prompt || prev.characters.length > 0
            ? prev
            : createDefaultRecipe(initial.settings.defaultModel),
        )
        if (initial.token.hasToken && !initial.account && !client.preview) {
          setOperation('refresh')
          const account = await client.refreshAccountState()
          if (active) patch({ account })
        }
      } catch (reason) {
        if (active) setError(errorMessage(reason))
      } finally {
        if (active) setOperation(null)
      }

      // Non-blocking hydration of local SQLite collections
      if (!active) return
      if (queueRevision.current === initialRevision) void readQueue()
      void client.listSnippets().then((items) => { if (active) setSnippets(items) }).catch(() => {})
      void client.listCharacterCards().then((items) => { if (active) setCharacterCards(items) }).catch(() => {})
      void client.listWildcards().then((items) => { if (active) setWildcards(items) }).catch(() => {})
    }

    void load()
    return () => {
      active = false
      queueRevision.current += 1
      for (const p of unlisteners) {
        void p.then((stop) => stop?.())
      }
    }
  }, [client, attempt, readQueue])

  // Native prices include per-batch cache hits. Never guess a free price on IPC failure.
  const costRecipe = useCostRecipe(recipe)
  const ready = state !== null
  useEffect(() => {
    if (!ready) return
    let cancelled = false
    setCostEstimate(null)
    setEstimateError('')
    const timer = window.setTimeout(() => {
      void client.estimateCost(costRecipe, batchCount)
        .then((est) => { if (!cancelled) setCostEstimate({ ...est, allowPaidSpendToken: null }) })
        .catch((err) => { if (!cancelled) setEstimateError(errorMessage(err)) })
    }, PRICE_DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [client, costRecipe, batchCount, ready, state?.account, archiveRevision])

  async function run(kind: Operation, task: () => Promise<void>) {
    if (operation) return
    setError('')
    setOperation(kind)
    try {
      await task()
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setOperation(null)
    }
  }

  async function refresh() {
    setOperation('refresh')
    try {
      patch({ account: await client.refreshAccountState() })
    } catch (reason) {
      const err = reason as StudioError | undefined
      if (err?.code !== 'AccountChanged') {
        const transient = err?.code === 'Network' || err?.code === 'RateLimited'
          || (err?.code === 'HttpStatus' && (err.data === 408 || err.data === 429 || err.data >= 500))
        setState((current) => current && {
          ...current,
          account: transient && current.account ? { ...current.account, stale: true } : null,
        })
      }
      throw reason
    }
  }

  function saveToken(value: string) {
    void run('token', async () => {
      const token = await client.saveApiToken(value)
      patch({ token, account: null })
      if (!client.preview) await refresh()
    })
  }

  function clearToken() {
    void run('token', async () => {
      const token = await client.clearApiToken()
      patch({ token, account: null })
    })
  }

  async function update(settings: StudioSettings) {
    const saved = await client.updateSettings(settings)
    if (saved.archiveDir !== archiveDir) {
      restoreRevision.current++
      setArchivedImages([])
      setGalleryImages([])
      setActiveImageId(null)
      invalidateArchive()
    }
    patch({ settings: saved })
  }

  function directory(path?: string) {
    if (client.preview && path === undefined) {
      setModal(true)
      return
    }
    void run('settings', async () => {
      const archiveDir = path ?? await client.chooseArchiveDirectory()
      if (state && archiveDir !== null) await update({ ...state.settings, archiveDir })
    })
  }

  // Guardrail-aware command executor
  async function executeGuardedAction(
    title: string,
    fn: (allowPaidSpendToken: string | null) => Promise<void>,
    allowPaidSpendToken: string | null = null,
  ) {
    if (submitting.current) return
    submitting.current = true
    setError('')
    setActionBusy(true)
    try {
      await fn(allowPaidSpendToken)
      setPendingGuardrail(null)
    } catch (err) {
      const studioErr = err as StudioError | null
      if (studioErr?.code === 'GuardrailConfirmationRequired' && studioErr.data) {
        setPendingGuardrail({
          estimate: studioErr.data,
          title,
          executeWithToken: (confirmedToken) => executeGuardedAction(title, fn, confirmedToken),
        })
      } else {
        // A failed submission must return to the editor, not leave the old
        // authorization actionable above a hidden error message.
        setPendingGuardrail(null)
        setError(errorMessage(err))
      }
    } finally {
      submitting.current = false
      setActionBusy(false)
    }
  }

  // A partial enqueue or a failed command cannot certify an incomplete queue.
  // If it supersedes a pending read, leave a retry instead of a stuck spinner.
  function invalidateQueueRead() {
    setQueueRead((status) => status === 'loading' ? 'failed' : status)
    return ++queueRevision.current
  }

  // A live event can arrive before its IPC response. Only apply the response
  // if neither a newer command nor a worker event has replaced the snapshot.
  async function updateQueue(command: () => Promise<QueueRow[]>) {
    const revision = invalidateQueueRead()
    const next = await command()
    if (revision !== queueRevision.current) return
    setQueue(next)
    setQueueRead('ready')
  }

  // Enqueue responses contain only newly added rows. Never replace a live
  // Running/Completed event with the earlier Pending snapshot.
  function mergeEnqueued(items: QueueRow[]) {
    invalidateQueueRead()
    setQueue((prev) => {
      const existing = new Set(prev.map((item) => item.id))
      const missing = items.filter((item) => !existing.has(item.id))
      return missing.length ? [...prev, ...missing] : prev
    })
  }

  function handleEnqueueGeneration() {
    const snapRecipe = structuredClone(recipe)
    const count = batchCount
    void executeGuardedAction(
      `生成队列 (${count} 次运行)`,
      async (token) => {
        mergeEnqueued(await client.enqueueGeneration(snapRecipe, count, token))
      },
    )
  }

  function handleSubmitXySweep(spec: XySweepSpec) {
    const cols = spec.x.values.length
    const rows = spec.y ? spec.y.values.length : 1
    void executeGuardedAction(
      `XY 变量矩阵 (${cols}×${rows} = ${cols * rows} 格)`,
      async (token) => {
        mergeEnqueued(await client.enqueueXySweep(spec, token))
        setXyModalOpen(false)
        setRightTab('queue')
      },
    )
  }

  function handleResumeQueue() {
    void executeGuardedAction('恢复暂停的生成队列', async (token) => {
      await updateQueue(() => client.resumeQueue(token))
    })
  }

  function handleRetryQueueItem(id: string) {
    void executeGuardedAction('重试生成队列任务', async (token) => {
      await updateQueue(() => client.retryQueueItem(id, token))
    })
  }

  // Reverse import & Vibe import (used by both OS Drag & Drop and File Input button)
  async function handleIncomingImportFile(file: File, vibeOnly = false) {
    if (importing.current) return
    importing.current = true
    setError('')
    try {
      const base64 = await fileToBase64(file)
      const result = await readImport(client, base64, file.name, vibeOnly)
      if ('vibes' in result) {
        const importedVibes = result.vibes
        if (recipe.vibes.length + importedVibes.length > MAX_REFERENCES) {
          setError(`最多挂载 ${MAX_REFERENCES} 个 Vibe，超出上限，本次未导入。`)
          return
        }
        importBackupRef.current = null
        setRecipe((prev) => ({
          ...prev,
          vibes: [...prev.vibes, ...importedVibes],
        }))
        setView('workbench')
        setImportNotice({
          title: `已导入 ${importedVibes.length} 个 Vibe 并挂载至当前配方`,
          source: file.name,
          warnings: [],
        })
      } else {
        const selection = ALL_FIELDS
        importBackupRef.current = { before: recipe, imported: result.recipe }
        setRecipe(applyImport(recipe, result.recipe, selection))
        setView('workbench')
        setImportNotice({
          title: '已从图片元数据完整还原生成配方',
          source: result.source || 'PNG Comment',
          warnings: [
            ...result.warnings,
            ...(recipe.preciseReferences.length || recipe.snippetIds.length ? ['保留当前精准参考和片段，请在生成前核对。'] : []),
            ...(recipe.img2img ? ['导入参数时已移除原重绘底图。'] : []),
          ],
          selection,
        })
      }
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      importing.current = false
    }
  }

  function handleToggleImportSelection(field: keyof ReverseImportSelection) {
    const snap = importBackupRef.current
    if (!snap || !importNotice?.selection) return
    const nextSel: ReverseImportSelection = {
      ...importNotice.selection,
      [field]: !importNotice.selection[field],
    }
    setImportNotice({ ...importNotice, selection: nextSel })
    setRecipe(applyImport(snap.before, snap.imported, nextSel))
  }

  function handleWindowDragEnter(e: DragEvent<HTMLDivElement>) {
    if (!e.dataTransfer?.types?.includes('Files')) return
    e.preventDefault()
    if (modal) return
    dragDepthRef.current += 1
    setDragOverlay(true)
  }

  function handleWindowDragOver(e: DragEvent<HTMLDivElement>) {
    if (!e.dataTransfer?.types?.includes('Files')) return
    e.preventDefault()
  }

  function handleWindowDragLeave(e: DragEvent<HTMLDivElement>) {
    if (!e.dataTransfer?.types?.includes('Files')) return
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragOverlay(false)
  }

  function handleWindowDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault()
    dragDepthRef.current = 0
    setDragOverlay(false)
    if (modal) return
    const file = e.dataTransfer?.files?.[0]
    if (file) {
      void handleIncomingImportFile(file)
    }
  }

  // Modular Library & Vibe handlers
  async function handlePrepareVibeFromImage(file: File) {
    if (importing.current) return
    if (recipe.vibes.length >= MAX_REFERENCES) {
      setError(`最多挂载 ${MAX_REFERENCES} 个 Vibe，请先移除一个。`)
      return
    }
    importing.current = true
    setError('')
    try {
      const base64 = await fileToBase64(file)
      const infoDefault = recipe.model === 'nai-diffusion-4-5-curated' ? 1.0 : 0.7
      const item = await client.prepareVibeFromImage(
        base64,
        file.name.replace(/\.[^.]+$/, ''),
        infoDefault,
        0.6,
      )
      setRecipe((prev) => ({
        ...prev,
        vibes: [...prev.vibes, item],
      }))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      importing.current = false
    }
  }

  async function handleExportVibes(includeSources: boolean) {
    setError('')
    try {
      if (!client.preview) {
        await client.saveVibeBundle(recipe.vibes, includeSources)
        return
      }
      const json = await client.exportVibeBundle(recipe.vibes, recipe.vibes.length > 1, includeSources)
      const ext = recipe.vibes.length > 1 ? 'naiv4vibebundle' : 'naiv4vibe'
      const date = new Date().toISOString().slice(0, 10)
      const blob = new Blob([json], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `${date}.${ext}`
      if (/jsdom/i.test(navigator.userAgent)) {
        link.onclick = (e) => e.preventDefault()
      }
      document.body.append(link)
      try {
        link.click()
      } finally {
        link.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
      }
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  function handleInsertPromptToken(tokenText: string) {
    if (promptInserterRef.current) {
      promptInserterRef.current(tokenText)
      return
    }
    setRecipe((prev) => ({
      ...prev,
      prompt: prev.prompt.trim()
        ? `${prev.prompt.trim().replace(/,\s*$/, '')}, ${tokenText}, `
        : `${tokenText}, `,
    }))
  }

  async function handleUpsertSnippet(snippet: Snippet): Promise<boolean> {
    setError('')
    try {
      const saved = await client.upsertSnippet(snippet)
      setSnippets((prev) => [...prev.filter((s) => s.id !== saved.id), saved])
      return true
    } catch (err) {
      setError(errorMessage(err))
      return false
    }
  }

  async function handleDeleteSnippet(id: string): Promise<boolean> {
    setError('')
    try {
      await client.deleteSnippet(id)
      setSnippets((prev) => prev.filter((s) => s.id !== id))
      setRecipe((prev) => ({
        ...prev,
        snippetIds: prev.snippetIds.filter((s) => s !== id),
      }))
      return true
    } catch (err) {
      setError(errorMessage(err))
      return false
    }
  }

  function handleApplyCharacterCard(card: CharacterCard) {
    setRecipe((prev) => {
      const maxChars = isV5Model(prev.model) ? 32 : 6
      const enabledCount = prev.characters.filter((c) => c.enabled).length
      const nextChar = structuredClone(card.character)
      if (nextChar.enabled && enabledCount >= maxChars) {
        nextChar.enabled = false
      }
      const nextCharacters =
        prev.characters.length < maxChars || !nextChar.enabled
          ? [...prev.characters, nextChar]
          : prev.characters

      // 1:1 mirror of Rust library::apply_character_card deduplication by (kind, imageBase64)
      const seenRefKeys = new Set(
        prev.preciseReferences.map((r) => `${r.kind}::${r.imageBase64}`),
      )
      const addedRefs = structuredClone(card.preciseReferences).filter((r) => {
        const key = `${r.kind}::${r.imageBase64}`
        if (seenRefKeys.has(key)) return false
        seenRefKeys.add(key)
        return true
      })
      const nextRefs = [...prev.preciseReferences, ...addedRefs].slice(0, 16)

      const addedVibes = structuredClone(card.vibes).filter(
        (v) =>
          !prev.vibes.some(
            (existing) =>
              (v.id.trim().length > 0 && existing.id === v.id)
              || JSON.stringify(existing) === JSON.stringify(v),
          ),
      )
      return {
        ...prev,
        useCoords: prev.useCoords || Boolean(nextChar.position && nextChar.enabled),
        characters: nextCharacters,
        preciseReferences: nextRefs,
        vibes: [...prev.vibes, ...addedVibes].slice(0, 16),
      }
    })
    setRightTab('prompts')
  }

  async function handleUpsertCharacterCard(card: CharacterCard): Promise<boolean> {
    setError('')
    try {
      const saved = await client.upsertCharacterCard(card)
      setCharacterCards((prev) => [...prev.filter((c) => c.id !== saved.id), saved])
      return true
    } catch (err) {
      setError(errorMessage(err))
      return false
    }
  }

  async function handleSaveCharacterFromStage(
    name: string,
    character: CharacterPrompt,
  ): Promise<boolean> {
    return handleUpsertCharacterCard({
      id: '',
      name,
      character: structuredClone(character),
      preciseReferences: structuredClone(recipe.preciseReferences.filter((r) => r.enabled)),
      vibes: structuredClone(recipe.vibes.filter((v) => v.enabled)),
    })
  }

  async function handleDeleteCharacterCard(id: string): Promise<boolean> {
    setError('')
    try {
      await client.deleteCharacterCard(id)
      setCharacterCards((prev) => prev.filter((c) => c.id !== id))
      return true
    } catch (err) {
      setError(errorMessage(err))
      return false
    }
  }

  async function handleUpsertWildcard(wildcard: Wildcard): Promise<boolean> {
    setError('')
    try {
      const saved = await client.upsertWildcard(wildcard)
      setWildcards((prev) => [...prev.filter((w) => w.id !== saved.id), saved])
      return true
    } catch (err) {
      setError(errorMessage(err))
      return false
    }
  }

  async function handleDeleteWildcard(id: string): Promise<boolean> {
    setError('')
    try {
      await client.deleteWildcard(id)
      setWildcards((prev) => prev.filter((w) => w.id !== id))
      return true
    } catch (err) {
      setError(errorMessage(err))
      return false
    }
  }

  // Mutations invalidate the gallery's current filtered page rather than
  // replacing it with unfiltered workbench results.
  function invalidateArchive() {
    recentRevision.current += 1
    setArchiveRevision((rev) => rev + 1)
  }

  async function handleToggleStar(img: ArchiveEntry) {
    try {
      const updated = await client.toggleArchivedStar(img.id, !img.starred)
      invalidateArchive()
      setArchivedImages((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
      setGalleryImages((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  async function handleDeleteArchivedImage(id: string, deleteFile: boolean) {
    try {
      await client.deleteArchivedImage(id, deleteFile)
      invalidateArchive()
      restoreRevision.current++
      setArchivedImages((prev) => prev.filter((item) => item.id !== id))
      setGalleryImages((prev) => prev.filter((item) => item.id !== id))
      if (activeImageId === id) setActiveImageId(null)
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  async function handleReindexArchive() {
    try {
      await client.reindexArchive()
      invalidateArchive()
      setMediaGeneration((n) => n + 1)
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  async function handleRestoreImageRecipe(img: ArchiveEntry) {
    const revision = ++restoreRevision.current
    try {
      const restored = img.recipe ?? await client.getArchivedRecipe(img.id)
      if (revision !== restoreRevision.current) return
      setRecipe(structuredClone(restored))
    } catch (err) {
      if (revision === restoreRevision.current) setError(errorMessage(err))
      return
    }
    setArchivedImages((prev) =>
      prev.some((item) => item.id === img.id) ? prev : [img, ...prev].slice(0, 12),
    )
    setActiveImageId(img.id)
    importBackupRef.current = null
    setView('workbench')
    setImportNotice({
      title: `已从归档作品 (Seed ${img.seed}) 回填完整配方`,
      source: '本地 PNG 归档库',
      warnings: [],
    })
  }

  if (!state) {
    return (
      <main className="loading">
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button type="button" className="outline" onClick={() => setAttempt(attempt + 1)}>重试</button>
          </>
        ) : <p role="status">正在读取本机设置…</p>}
      </main>
    )
  }

  const { account, token, settings } = state
  const busy = operation !== null || actionBusy || appUpdate.locked
  const showSettings = () => setModal(true)
  const showXy = () => {
    setError('')
    setXyModalOpen(true)
  }
  const refreshAccount = () => void run('refresh', refresh)

  const queueView: QueueView = {
    rows: queue, status: queueRead, read: readQueue,
    activeCount: queueRead === 'ready' ? queue.filter((q) =>
      ['Running', 'Pending', 'Paused', 'MaybeProcessed'].includes(q.status),
    ).length : null,
  }
  const runningCount = queue.filter((q) => q.status === 'Running').length

  return (
    <div
      className="studio"
      onDragEnter={handleWindowDragEnter}
      onDragOver={handleWindowDragOver}
      onDragLeave={handleWindowDragLeave}
      onDrop={handleWindowDrop}
    >
      <Topbar
        state={state}
        busy={busy}
        refreshing={operation === 'refresh'}
        view={view}
        activeQueueCount={queueView.activeCount}
        onView={setView}
        onSettings={showSettings}
        onOpenQueue={() => {
          setView('workbench')
          setRightTab('queue')
        }}
        onReverseImportFile={(file) => void handleIncomingImportFile(file)}
        onToggleGuardrail={() => void run('settings', () =>
          update({ ...settings, anlasGuardrailEnabled: !settings.anlasGuardrailEnabled }),
        )}
      />

      {error && !modal && !xyModalOpen && (
        <div className="global-alert-strip">
          <p className="message" role="alert">{error}</p>
        </div>
      )}

      {view === 'workbench' ? (
        <main className="workbench-shell">
          <LeftInspector
            recipe={recipe}
            settings={settings}
            busy={busy}
            snippets={snippets}
            characterCards={characterCards}
            wildcards={wildcards}
            onChangeRecipe={(updater) => setRecipe((prev) => updater(prev))}
            onPrepareVibeFromImage={handlePrepareVibeFromImage}
            onImportVibeFile={(file) => handleIncomingImportFile(file, true)}
            onExportVibes={handleExportVibes}
            onChooseDirectory={() => directory()}
            onInsertPromptToken={handleInsertPromptToken}
            onUpsertSnippet={handleUpsertSnippet}
            onDeleteSnippet={handleDeleteSnippet}
            onApplyCharacterCard={handleApplyCharacterCard}
            onUpsertCharacterCard={handleUpsertCharacterCard}
            onDeleteCharacterCard={handleDeleteCharacterCard}
            onUpsertWildcard={handleUpsertWildcard}
            onDeleteWildcard={handleDeleteWildcard}
          />

          <CenterStage
            recipe={recipe}
            account={account}
            token={token}
            previewMode={client.preview}
            busy={busy}
            runningCount={runningCount}
            liveFrame={liveFrame}
            activeImage={activeImage}
            activeImageUrl={inspection?.url ?? null}
            archived={inspection?.details}
            archiveError={inspection?.error}
            recentImages={archivedImages}
            imageUrls={thumbnails}
            costEstimate={costEstimate}
            estimateError={estimateError}
            batchCount={batchCount}
            importNotice={importNotice}
            onToggleImportSelection={handleToggleImportSelection}
            onDismissImportNotice={() => { importBackupRef.current = null; setImportNotice(null) }}
            onSelectRecentImage={(img) => setActiveImageId(img.id)}
            onToggleStar={(img) => void handleToggleStar(img)}
            onLockSeed={(seed) => setRecipe((prev) => ({ ...prev, seed }))}
            onSetAsImg2Img={(dataUrl) =>
              setRecipe((prev) => ({
                ...prev,
                img2img: {
                  imageBase64: dataUrl,
                  strength: prev.img2img?.strength ?? 0.65,
                  noise: prev.img2img?.noise ?? 0.0,
                },
              }))
            }
            onLoadRecipeFromImage={handleRestoreImageRecipe}
            onChangeBatchCount={setBatchCount}
            onEnqueueGeneration={handleEnqueueGeneration}
            onOpenXyModal={showXy}
            onOpenSettings={showSettings}
            onRefreshAccount={refreshAccount}
          />

          <RightInspector
            tab={rightTab}
            onTabChange={setRightTab}
            recipe={recipe}
            snippets={snippets}
            queue={queueView}
            client={client}
            onChangeRecipe={(updater) => setRecipe((prev) => updater(prev))}
            onSaveCharacterAsCard={handleSaveCharacterFromStage}
            onRegisterInserter={handleRegisterInserter}
            onPauseQueue={() => {
              void updateQueue(() => client.pauseQueue()).catch((err) => setError(errorMessage(err)))
            }}
            onResumeQueue={handleResumeQueue}
            onCancelQueueItem={(id) => {
              void updateQueue(() => client.cancelQueueItem(id)).catch((err) => setError(errorMessage(err)))
            }}
            onRetryQueueItem={handleRetryQueueItem}
            onRemoveQueueItem={(id) => {
              void updateQueue(() => client.removeQueueItem(id)).catch((err) => setError(errorMessage(err)))
            }}
            onClearFinishedQueue={() => {
              void updateQueue(() => client.clearFinishedQueue()).catch((err) => setError(errorMessage(err)))
            }}
            onRefreshAccount={refreshAccount}
            onOpenXyModal={showXy}
          />
        </main>
      ) : (
        <main className="gallery-shell">
          <GalleryView
            key={settings.archiveDir}
            client={client}
            settings={settings}
            busy={busy}
            images={galleryImages}
            thumbnails={thumbnails}
            inspections={inspections}
            onEnsureThumbnail={ensureThumbnail}
            onEnsureImage={ensureImage}
            revision={archiveRevision}
            onPageLoaded={setGalleryImages}
            onReindexArchive={handleReindexArchive}
            onToggleStar={handleToggleStar}
            onDeleteImage={handleDeleteArchivedImage}
            onRestoreToWorkbench={handleRestoreImageRecipe}
            onChooseDirectory={() => directory()}
          />
        </main>
      )}

      {dragOverlay && (
        <div className="global-drop-overlay" role="region" aria-label="拖放逆向解析浮层">
          <div className="drop-overlay-card">
            <FileUp />
            <h2>释放文件以逆向导入配方或 Vibe</h2>
            <p>支持 NovelAI PNG / WebP（tEXt · iTXt · EXIF · Alpha Stealth LSB）及 .naiv4vibe / .naiv4vibebundle</p>
          </div>
        </div>
      )}

      {client.preview && (
        <footer className="preview-note">
          <Monitor /> 浏览器预览 · 设置仅在当前页面生效，请勿输入真实令牌
        </footer>
      )}

      {modal && (
        <VaultModal
          state={state}
          update={appUpdate}
          queue={queueView}
          preview={client.preview}
          busy={busy}
          error={error}
          onClose={() => {
            if (!appUpdate.dismiss()) return
            setModal(false)
            setError('')
          }}
          onSave={saveToken}
          onClear={clearToken}
          onRefresh={refreshAccount}
          onDirectory={directory}
        />
      )}

      {xyModalOpen && (
        <XySweepModal
          recipe={recipe}
          snippets={snippets}
          client={client}
          busy={busy}
          submissionError={error}
          onSubmitSweep={handleSubmitXySweep}
          onClose={() => { setXyModalOpen(false); setError('') }}
        />
      )}

      {pendingGuardrail && (
        <GuardrailModal
          estimate={pendingGuardrail.estimate}
          actionTitle={pendingGuardrail.title}
          account={account}
          busy={busy}
          onConfirm={(confirmedToken) => void pendingGuardrail.executeWithToken(confirmedToken)}
          onCancel={() => setPendingGuardrail(null)}
        />
      )}
    </div>
  )
}
