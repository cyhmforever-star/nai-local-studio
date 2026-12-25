import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import { FileUp, Monitor } from 'lucide-react'
import {
  CenterStage,
  type ReverseImportNotice,
  type ReverseImportSelection,
} from './components/CenterStage'
import { GalleryView } from './components/GalleryView'
import { GuardrailModal } from './components/GuardrailModal'
import { LeftInspector } from './components/LeftInspector'
import { RightInspector, type RightTab } from './components/RightInspector'
import { Topbar, type View } from './components/Topbar'
import { VaultModal } from './components/VaultModal'
import { XySweepModal } from './components/XySweepModal'
import {
  errorMessage,
  ipc,
  type ArchiveQueryParams,
  type StudioIpc,
} from './lib/ipc'
import {
  createDefaultRecipe,
  estimateBatchCostLocal,
  fileToBase64,
  isV5Model,
} from './lib/recipe'
import type {
  ArchivedImage,
  BootstrapState,
  CharacterCard,
  CharacterPrompt,
  CostEstimate,
  DenoisingFrame,
  GenerationRecipe,
  QueueItem,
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
  const [xyModalOpen, setXyModalOpen] = useState(false)
  const [rightTab, setRightTab] = useState<RightTab>('prompts')
  const [operation, setOperation] = useState<Operation | null>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  // Workbench recipe & live studio state
  const [recipe, setRecipe] = useState<GenerationRecipe>(() => createDefaultRecipe())
  const [batchCount, setBatchCount] = useState(1)
  const [costEstimate, setCostEstimate] = useState<CostEstimate>(() =>
    estimateBatchCostLocal([createDefaultRecipe()], null),
  )
  const [queue, setQueue] = useState<QueueItem[]>([])
  const [liveFrame, setLiveFrame] = useState<DenoisingFrame | null>(null)
  const [snippets, setSnippets] = useState<Snippet[]>([])
  const [characterCards, setCharacterCards] = useState<CharacterCard[]>([])
  const [wildcards, setWildcards] = useState<Wildcard[]>([])
  // Keep Workbench recent outputs isolated from Gallery filtered queries
  const [archivedImages, setArchivedImages] = useState<ArchivedImage[]>([])
  const [galleryImages, setGalleryImages] = useState<ArchivedImage[]>([])
  const [imageUrls, setImageUrls] = useState<Record<string, string>>({})
  const [activeImageId, setActiveImageId] = useState<string | null>(null)
  const [importNotice, setImportNotice] = useState<ReverseImportNotice | null>(null)
  const [pendingGuardrail, setPendingGuardrail] = useState<PendingGuardrailAction | null>(null)
  const [dragOverlay, setDragOverlay] = useState(false)

  const dragDepthRef = useRef(0)
  const promptInserterRef = useRef<((token: string) => void) | null>(null)
  const loadedUrlIdsRef = useRef<Set<string>>(new Set())
  const inFlightUrlIdsRef = useRef<Set<string>>(new Set())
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

  // O(N) deduplicated disk read: each archived image ID is read at most once concurrently or sequentially
  const ensureImageUrl = useCallback((id: string) => {
    if (!id || loadedUrlIdsRef.current.has(id) || inFlightUrlIdsRef.current.has(id)) {
      return
    }
    inFlightUrlIdsRef.current.add(id)
    void client
      .readArchivedImageDataUrl(id)
      .then((dataUrl) => {
        inFlightUrlIdsRef.current.delete(id)
        loadedUrlIdsRef.current.add(id)
        setImageUrls((prev) => (prev[id] ? prev : { ...prev, [id]: dataUrl }))
      })
      .catch(() => {
        inFlightUrlIdsRef.current.delete(id)
      })
  }, [client])

  // Primary bootstrap + live event subscriptions
  useEffect(() => {
    let active = true
    loadedUrlIdsRef.current.clear()
    inFlightUrlIdsRef.current.clear()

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
        setQueue(items)
        const anyRunning = items.some((i) => i.status === 'Running')
        if (!anyRunning) {
          setLiveFrame(null)
        }
      }).catch(() => undefined),
      client.listen('ArchiveIndexed', (img) => {
        if (!active) return
        setArchivedImages((prev) => [img, ...prev.filter((x) => x.id !== img.id)])
        setGalleryImages((prev) => [img, ...prev.filter((x) => x.id !== img.id)])
        setActiveImageId(img.id)
        setLiveFrame(null)
        ensureImageUrl(img.id)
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
      void client.listQueue().then((items) => { if (active) setQueue(items) }).catch(() => {})
      void client.listSnippets().then((items) => { if (active) setSnippets(items) }).catch(() => {})
      void client.listCharacterCards().then((items) => { if (active) setCharacterCards(items) }).catch(() => {})
      void client.listWildcards().then((items) => { if (active) setWildcards(items) }).catch(() => {})
      void client.listArchivedImages({ limit: 50, offset: 0 }).then((items) => {
        if (!active) return
        setArchivedImages(items)
        setGalleryImages(items)
        if (items[0]) {
          setActiveImageId((curr) => curr ?? items[0].id)
          ensureImageUrl(items[0].id)
        }
      }).catch(() => {})
    }

    void load()
    return () => {
      active = false
      for (const p of unlisteners) {
        void p.then((stop) => stop?.())
      }
    }
  }, [client, attempt, ensureImageUrl])

  // Real-time Anlas preflight estimate
  useEffect(() => {
    if (!state) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      void client
        .estimateCost(recipe)
        .then((est) => {
          if (!cancelled) setCostEstimate(est)
        })
        .catch(() => {
          if (!cancelled) {
            setCostEstimate(estimateBatchCostLocal([recipe], state.account))
          }
        })
    }, 25)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [client, recipe, state])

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
    patch({ account: null })
    const account = await client.refreshAccountState()
    patch({ account })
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
    patch({ settings: await client.updateSettings(settings) })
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
        setError(errorMessage(err))
      }
    } finally {
      setActionBusy(false)
    }
  }

  function handleEnqueueGeneration() {
    const snapRecipe = structuredClone(recipe)
    const count = batchCount
    void executeGuardedAction(
      `生成队列 (${count} 次运行)`,
      async (token) => {
        const items = await client.enqueueGeneration(snapRecipe, count, token)
        // Preserve fresher statuses already delivered by live QueueUpdated events
        setQueue((prev) => {
          const existingIds = new Set(prev.map((p) => p.id))
          const missing = items.filter((i) => !existingIds.has(i.id))
          return missing.length > 0 ? [...prev, ...missing] : prev
        })
      },
    )
  }

  function handleSubmitXySweep(spec: XySweepSpec) {
    const cols = spec.x.values.length
    const rows = spec.y ? spec.y.values.length : 1
    void executeGuardedAction(
      `XY 变量矩阵 (${cols}×${rows} = ${cols * rows} 格)`,
      async (token) => {
        const items = await client.enqueueXySweep(spec, token)
        setQueue((prev) => {
          const existingIds = new Set(prev.map((p) => p.id))
          const missing = items.filter((i) => !existingIds.has(i.id))
          return missing.length > 0 ? [...prev, ...missing] : prev
        })
        setXyModalOpen(false)
        setRightTab('queue')
      },
    )
  }

  function handleResumeQueue() {
    void executeGuardedAction('恢复暂停的生成队列', async (token) => {
      const next = await client.resumeQueue(token)
      setQueue(next)
    })
  }

  function handleRetryQueueItem(id: string) {
    void executeGuardedAction('重试生成队列任务', async (token) => {
      const next = await client.retryQueueItem(id, token)
      setQueue(next)
    })
  }

  // Reverse import & Vibe import (used by both OS Drag & Drop and File Input button)
  async function handleIncomingImportFile(file: File) {
    setError('')
    try {
      const base64 = await fileToBase64(file)
      const lower = file.name.toLowerCase()
      if (lower.endsWith('.naiv4vibe') || lower.endsWith('.naiv4vibebundle')) {
        const importedVibes = await client.importVibeFile(base64, file.name)
        setRecipe((prev) => ({
          ...prev,
          vibes: [...prev.vibes, ...importedVibes].slice(0, 16),
        }))
        setView('workbench')
        setImportNotice({
          title: `已导入 ${importedVibes.length} 个 Vibe 并挂载至当前配方`,
          source: file.name,
          warnings: [],
        })
      } else {
        const result = await client.reverseImportImage(base64)
        const selection: ReverseImportSelection = {
          prompts: true,
          characters: true,
          settings: true,
          seed: true,
          vibes: true,
        }
        importBackupRef.current = {
          before: structuredClone(recipe),
          imported: structuredClone(result.recipe),
        }
        setRecipe(result.recipe)
        setView('workbench')
        setImportNotice({
          title: '已从图片元数据完整还原生成配方',
          source: result.source || 'PNG Comment',
          warnings: result.warnings,
          selection,
        })
      }
    } catch (err) {
      setError(errorMessage(err))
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
    const { before, imported } = snap
    setRecipe({
      ...(nextSel.settings ? imported : before),
      prompt: nextSel.prompts ? imported.prompt : before.prompt,
      negativePrompt: nextSel.prompts ? imported.negativePrompt : before.negativePrompt,
      characters: nextSel.characters ? imported.characters : before.characters,
      useCoords: nextSel.characters ? imported.useCoords : before.useCoords,
      seed: nextSel.seed ? imported.seed : before.seed,
      vibes: nextSel.vibes ? imported.vibes : before.vibes,
      preciseReferences: before.preciseReferences,
      snippetIds: before.snippetIds,
    })
  }

  function handleWindowDragEnter(e: DragEvent<HTMLDivElement>) {
    if (!e.dataTransfer?.types?.includes('Files')) return
    e.preventDefault()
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
    const file = e.dataTransfer?.files?.[0]
    if (file) {
      void handleIncomingImportFile(file)
    }
  }

  // Modular Library & Vibe handlers
  async function handlePrepareVibeFromImage(file: File) {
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
        vibes: [...prev.vibes, item].slice(0, 16),
      }))
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  async function handleExportVibes() {
    setError('')
    try {
      const json = await client.exportVibeBundle(recipe.vibes, recipe.vibes.length > 1)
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
      link.click()
      URL.revokeObjectURL(url)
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

  // Gallery & Archive handlers (filtering updates galleryImages without clobbering Workbench archivedImages)
  const handleQueryArchive = useCallback(async (params: ArchiveQueryParams) => {
    try {
      const list = await client.listArchivedImages(params)
      setGalleryImages(list)
    } catch {
      // Ignore unmocked background query errors
    }
  }, [client])

  async function handleToggleStar(img: ArchivedImage) {
    try {
      const updated = await client.toggleArchivedStar(img.id, !img.starred)
      setArchivedImages((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
      setGalleryImages((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  async function handleDeleteArchivedImage(id: string, deleteFile: boolean) {
    try {
      await client.deleteArchivedImage(id, deleteFile)
      loadedUrlIdsRef.current.delete(id)
      inFlightUrlIdsRef.current.delete(id)
      setImageUrls((prev) => {
        if (!(id in prev)) return prev
        const next = { ...prev }
        delete next[id]
        return next
      })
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
      const list = await client.listArchivedImages({ limit: 100, offset: 0 })
      setArchivedImages(list)
      setGalleryImages(list)
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  function handleRestoreImageRecipe(img: ArchivedImage) {
    setRecipe(structuredClone(img.recipe))
    setArchivedImages((prev) =>
      prev.some((item) => item.id === img.id) ? prev : [img, ...prev],
    )
    setActiveImageId(img.id)
    ensureImageUrl(img.id)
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
  const busy = operation !== null || actionBusy
  const showSettings = () => setModal(true)
  const refreshAccount = () => void run('refresh', refresh)

  const activeQueueCount = queue.filter((q) =>
    ['Running', 'Pending', 'Paused', 'MaybeProcessed'].includes(q.status),
  ).length
  const runningCount = queue.filter((q) => q.status === 'Running').length
  const activeImage =
    archivedImages.find((img) => img.id === activeImageId) ?? archivedImages[0] ?? null
  const activeImageUrl = activeImage ? imageUrls[activeImage.id] ?? null : null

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
        activeQueueCount={activeQueueCount}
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

      {error && !modal && (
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
            onImportVibeFile={handleIncomingImportFile}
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
            activeImageUrl={activeImageUrl}
            recentImages={archivedImages}
            imageUrls={imageUrls}
            costEstimate={costEstimate}
            batchCount={batchCount}
            importNotice={importNotice}
            onToggleImportSelection={handleToggleImportSelection}
            onDismissImportNotice={() => setImportNotice(null)}
            onSelectRecentImage={(img) => {
              setActiveImageId(img.id)
              ensureImageUrl(img.id)
            }}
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
            onOpenXyModal={() => setXyModalOpen(true)}
            onOpenSettings={showSettings}
            onRefreshAccount={refreshAccount}
          />

          <RightInspector
            tab={rightTab}
            onTabChange={setRightTab}
            recipe={recipe}
            snippets={snippets}
            queue={queue}
            client={client}
            onChangeRecipe={(updater) => setRecipe((prev) => updater(prev))}
            onSaveCharacterAsCard={handleSaveCharacterFromStage}
            onRegisterInserter={handleRegisterInserter}
            onPauseQueue={() => {
              void client.pauseQueue().then(setQueue).catch((err) => setError(errorMessage(err)))
            }}
            onResumeQueue={handleResumeQueue}
            onCancelQueueItem={(id) => {
              void client.cancelQueueItem(id).then(setQueue).catch((err) => setError(errorMessage(err)))
            }}
            onRetryQueueItem={handleRetryQueueItem}
            onRemoveQueueItem={(id) => {
              void client.removeQueueItem(id).then(setQueue).catch((err) => setError(errorMessage(err)))
            }}
            onClearFinishedQueue={() => {
              void client.clearFinishedQueue().then(setQueue).catch((err) => setError(errorMessage(err)))
            }}
            onRefreshAccount={refreshAccount}
            onOpenXyModal={() => setXyModalOpen(true)}
          />
        </main>
      ) : (
        <main className="gallery-shell">
          <GalleryView
            client={client}
            settings={settings}
            busy={busy}
            images={galleryImages}
            imageUrls={imageUrls}
            onEnsureImageUrl={ensureImageUrl}
            onQueryArchive={handleQueryArchive}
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
          preview={client.preview}
          busy={busy}
          error={error}
          onClose={() => { setModal(false); setError('') }}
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
          onSubmitSweep={handleSubmitXySweep}
          onClose={() => setXyModalOpen(false)}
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
