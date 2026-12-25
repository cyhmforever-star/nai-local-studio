import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import type {
  AccountState,
  ArchivedImage,
  BootstrapState,
  CharacterCard,
  CostEstimate,
  GenerationRecipe,
  ModelId,
  QueueItem,
  ReverseImportResult,
  Snippet,
  StudioError,
  StudioEvents,
  StudioSettings,
  TagSuggestion,
  TagWeightAdjustment,
  TokenStatus,
  VibeItem,
  Wildcard,
  XySweepSpec,
} from '../types/domain'

export interface ArchiveQueryParams {
  searchQuery?: string | null
  tag?: string | null
  model?: ModelId | null
  starredOnly?: boolean
  limit?: number
  offset?: number
}

export interface StudioIpc {
  readonly preview: boolean
  getBootstrapState(): Promise<BootstrapState>
  saveApiToken(token: string): Promise<TokenStatus>
  clearApiToken(): Promise<TokenStatus>
  refreshAccountState(): Promise<AccountState>
  updateSettings(settings: StudioSettings): Promise<StudioSettings>
  chooseArchiveDirectory(): Promise<string | null>
  estimateCost(recipe: GenerationRecipe): Promise<CostEstimate>
  estimateXyCost(spec: XySweepSpec): Promise<CostEstimate>
  enqueueGeneration(
    recipe: GenerationRecipe,
    count: number,
    allowPaidSpendToken?: string | null,
  ): Promise<QueueItem[]>
  enqueueXySweep(
    spec: XySweepSpec,
    allowPaidSpendToken?: string | null,
  ): Promise<QueueItem[]>
  listQueue(): Promise<QueueItem[]>
  pauseQueue(): Promise<QueueItem[]>
  resumeQueue(allowPaidSpendToken?: string | null): Promise<QueueItem[]>
  cancelQueueItem(id: string): Promise<QueueItem[]>
  retryQueueItem(id: string, allowPaidSpendToken?: string | null): Promise<QueueItem[]>
  removeQueueItem(id: string): Promise<QueueItem[]>
  clearFinishedQueue(): Promise<QueueItem[]>
  prepareVibeFromImage(
    imageBase64: string,
    name: string,
    informationExtracted: number,
    strength: number,
  ): Promise<VibeItem>
  importVibeFile(bytesBase64: string, fileName: string): Promise<VibeItem[]>
  exportVibeBundle(vibes: VibeItem[], asBundle: boolean): Promise<string>
  reverseImportImage(bytesBase64: string): Promise<ReverseImportResult>
  listArchivedImages(params?: ArchiveQueryParams): Promise<ArchivedImage[]>
  readArchivedImageDataUrl(id: string): Promise<string>
  toggleArchivedStar(id: string, starred: boolean): Promise<ArchivedImage>
  deleteArchivedImage(id: string, deleteFile: boolean): Promise<void>
  reindexArchive(): Promise<number>
  listSnippets(): Promise<Snippet[]>
  upsertSnippet(snippet: Snippet): Promise<Snippet>
  deleteSnippet(id: string): Promise<void>
  listCharacterCards(): Promise<CharacterCard[]>
  upsertCharacterCard(card: CharacterCard): Promise<CharacterCard>
  deleteCharacterCard(id: string): Promise<void>
  listWildcards(): Promise<Wildcard[]>
  upsertWildcard(wildcard: Wildcard): Promise<Wildcard>
  deleteWildcard(id: string): Promise<void>
  suggestTags(
    query: string,
    model: ModelId,
    furryMode: boolean,
    online: boolean,
  ): Promise<TagSuggestion[]>
  adjustTagWeight(
    prompt: string,
    selectionStart: number,
    selectionEnd: number,
    delta: number,
  ): Promise<TagWeightAdjustment>
  listen<K extends keyof StudioEvents>(
    event: K,
    handler: (payload: StudioEvents[K]) => void,
  ): Promise<UnlistenFn>
}

const desktop: StudioIpc = {
  preview: false,
  getBootstrapState: () => invoke('get_bootstrap_state'),
  saveApiToken: (token) => invoke('save_api_token', { token }),
  clearApiToken: () => invoke('clear_api_token'),
  refreshAccountState: () => invoke('refresh_account_state'),
  updateSettings: (settings) => invoke('update_settings', { settings }),
  chooseArchiveDirectory: () => open({
    directory: true,
    multiple: false,
    title: '选择 PNG 归档目录',
  }),
  estimateCost: (recipe) => invoke('estimate_cost', { recipe }),
  estimateXyCost: (spec) => invoke('estimate_xy_cost', { spec }),
  enqueueGeneration: (recipe, count, allowPaidSpendToken = null) => invoke('enqueue_generation', {
    recipe,
    count,
    allowPaidSpendToken,
  }),
  enqueueXySweep: (spec, allowPaidSpendToken = null) => invoke('enqueue_xy_sweep', {
    spec,
    allowPaidSpendToken,
  }),
  listQueue: () => invoke('list_queue'),
  pauseQueue: () => invoke('pause_queue'),
  resumeQueue: (allowPaidSpendToken = null) => invoke('resume_queue', { allowPaidSpendToken }),
  cancelQueueItem: (id) => invoke('cancel_queue_item', { id }),
  retryQueueItem: (id, allowPaidSpendToken = null) => invoke('retry_queue_item', {
    id,
    allowPaidSpendToken,
  }),
  removeQueueItem: (id) => invoke('remove_queue_item', { id }),
  clearFinishedQueue: () => invoke('clear_finished_queue'),
  prepareVibeFromImage: (imageBase64, name, informationExtracted, strength) => invoke(
    'prepare_vibe_from_image',
    { imageBase64, name, informationExtracted, strength },
  ),
  importVibeFile: (bytesBase64, fileName) => invoke('import_vibe_file', { bytesBase64, fileName }),
  exportVibeBundle: (vibes, asBundle) => invoke('export_vibe_bundle', { vibes, asBundle }),
  reverseImportImage: (bytesBase64) => invoke('reverse_import_image', { bytesBase64 }),
  listArchivedImages: (params = {}) => invoke('list_archived_images', {
    searchQuery: params.searchQuery ?? null,
    tag: params.tag ?? null,
    model: params.model ?? null,
    starredOnly: params.starredOnly ?? false,
    limit: params.limit ?? 50,
    offset: params.offset ?? 0,
  }),
  readArchivedImageDataUrl: (id) => invoke('read_archived_image_data_url', { id }),
  toggleArchivedStar: (id, starred) => invoke('toggle_archived_star', { id, starred }),
  deleteArchivedImage: (id, deleteFile) => invoke('delete_archived_image', { id, deleteFile }),
  reindexArchive: () => invoke('reindex_archive'),
  listSnippets: () => invoke('list_snippets'),
  upsertSnippet: (snippet) => invoke('upsert_snippet', { snippet }),
  deleteSnippet: (id) => invoke('delete_snippet', { id }),
  listCharacterCards: () => invoke('list_character_cards'),
  upsertCharacterCard: (card) => invoke('upsert_character_card', { card }),
  deleteCharacterCard: (id) => invoke('delete_character_card', { id }),
  listWildcards: () => invoke('list_wildcards'),
  upsertWildcard: (wildcard) => invoke('upsert_wildcard', { wildcard }),
  deleteWildcard: (id) => invoke('delete_wildcard', { id }),
  suggestTags: (query, model, furryMode, online) => invoke('suggest_tags', {
    query,
    model,
    furryMode,
    online,
  }),
  adjustTagWeight: (prompt, selectionStart, selectionEnd, delta) => invoke('adjust_tag_weight', {
    prompt,
    selectionStart,
    selectionEnd,
    delta,
  }),
  listen: (event, handler) => listen<StudioEvents[typeof event]>(
    event,
    ({ payload }) => handler(payload),
  ),
}

const PREVIEW_TAGS: TagSuggestion[] = [
  { tag: '1girl', aliases: ['女孩', '少女', '单人女孩'], count: 6_500_000, confidence: 1 },
  { tag: 'solo', aliases: ['单人'], count: 5_400_000, confidence: 1 },
  { tag: 'silver hair', aliases: ['银发', '白发'], count: 1_100_000, confidence: 1 },
  { tag: 'long hair', aliases: ['长发'], count: 4_300_000, confidence: 1 },
  { tag: 'blue eyes', aliases: ['蓝眼', '蓝色眼睛'], count: 2_200_000, confidence: 1 },
  { tag: 'school uniform', aliases: ['校服', '制服'], count: 1_500_000, confidence: 1 },
  { tag: 'night sky', aliases: ['夜空'], count: 420_000, confidence: 1 },
  { tag: 'starry sky', aliases: ['星空'], count: 390_000, confidence: 1 },
]

function previewId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`
}

function previewAdjustTagWeight(
  prompt: string,
  selectionStart: number,
  selectionEnd: number,
  delta: number,
): TagWeightAdjustment {
  const start = Math.max(0, Math.min(selectionStart, prompt.length))
  const end = Math.max(start, Math.min(selectionEnd, prompt.length))
  let spanStart = start
  let spanEnd = end
  if (spanStart === spanEnd) {
    while (spanStart > 0 && prompt[spanStart - 1] !== ',' && prompt[spanStart - 1] !== '\n') {
      spanStart -= 1
    }
    while (spanEnd < prompt.length && prompt[spanEnd] !== ',' && prompt[spanEnd] !== '\n') {
      spanEnd += 1
    }
  }
  const raw = prompt.slice(spanStart, spanEnd)
  const lead = raw.length - raw.trimStart().length
  const trail = raw.length - raw.trimEnd().length
  const targetStart = spanStart + lead
  const targetEnd = Math.max(targetStart, spanEnd - trail)
  const target = prompt.slice(targetStart, targetEnd)
  if (!target) return { prompt, selectionStart: start, selectionEnd: end }

  const weighted = /^(-?\d+(?:\.\d+)?)::(.+)::$/.exec(target)
  const current = weighted ? Number.parseFloat(weighted[1]) : 1.0
  const inner = weighted ? weighted[2] : target
  const next = Math.round(Math.max(0.05, Math.min(3.0, current + delta)) * 100) / 100
  const formatted = Math.abs(next - 1.0) < 0.001
    ? inner
    : `${Number(next.toFixed(2))}::${inner}::`
  const updated = prompt.slice(0, targetStart) + formatted + prompt.slice(targetEnd)
  return {
    prompt: updated,
    selectionStart: targetStart,
    selectionEnd: targetStart + formatted.length,
  }
}

// Preview sessions keep only the presence flag. Never retain or send a token,
// and never invent a balance when there is no explicit test fixture.
export function createPreviewIpc(subscription?: AccountState): StudioIpc {
  const events = new EventTarget()
  let settings: StudioSettings = {
    archiveDir: '',
    anlasGuardrailEnabled: true,
    defaultModel: 'nai-diffusion-5-full',
    streamPreviews: true,
    requestIntervalMs: 1500,
  }
  let hasToken = false
  let account: AccountState | null = null
  let queue: QueueItem[] = []
  let snippets: Snippet[] = []
  let characterCards: CharacterCard[] = []
  let wildcards: Wildcard[] = []
  let archived: ArchivedImage[] = []
  const archivedDataUrls = new Map<string, string>()

  const status = () => ({ hasToken, maskedToken: hasToken ? 'pst-••••' : null })
  function emit<K extends keyof StudioEvents>(event: K, detail: StudioEvents[K]) {
    events.dispatchEvent(new CustomEvent(event, { detail }))
  }
  function setAccount(value: AccountState | null) {
    account = value
    emit('AccountUpdated', value)
  }

  function estimatePreview(count: number, hasPaidOption: boolean): CostEstimate {
    const opusFree = Boolean(account?.isOpus) && !hasPaidOption
    const perImage = opusFree ? 0 : 5
    const total = perImage * count
    return {
      totalAnlas: total,
      lineItems: total === 0
        ? [{ label: 'Opus Free', quantity: count, unitAnlas: 0, totalAnlas: 0 }]
        : [{ label: 'Generation', quantity: count, unitAnlas: perImage, totalAnlas: total }],
      allowPaidSpendToken: total > 0 ? `preview-confirm-${total}-${count}` : null,
    }
  }

  return {
    preview: true,
    async getBootstrapState() {
      return { settings: { ...settings }, token: status(), account }
    },
    async saveApiToken(token) {
      if (!/^pst-[!-~]+$/.test(token.trim())) throw { code: 'InvalidToken' } satisfies StudioError
      hasToken = true
      setAccount(null)
      return status()
    },
    async clearApiToken() {
      hasToken = false
      setAccount(null)
      return status()
    },
    async refreshAccountState() {
      if (!hasToken) throw { code: 'MissingToken' } satisfies StudioError
      if (!subscription) throw { code: 'PreviewOnly' } satisfies StudioError
      setAccount(subscription)
      return subscription
    },
    async updateSettings(next) {
      if (next.archiveDir.includes('pst-')) throw { code: 'InvalidArchiveDirectory' } satisfies StudioError
      settings = { ...next }
      return { ...settings }
    },
    async chooseArchiveDirectory() {
      // The browser preview offers a text field instead of a native picker.
      return null
    },
    async estimateCost(recipe) {
      const hasPaid = recipe.width * recipe.height > 1024 * 1024
        || recipe.steps > 28
        || recipe.nSamples > 1
        || recipe.preciseReferences.some((r) => r.enabled)
      return estimatePreview(1, hasPaid)
    },
    async estimateXyCost(spec) {
      const cells = spec.x.values.length * (spec.y ? spec.y.values.length : 1)
      const hasPaid = spec.recipe.width * spec.recipe.height > 1024 * 1024 || spec.recipe.steps > 28
      return estimatePreview(cells, hasPaid)
    },
    async enqueueGeneration(recipe, count, allowPaidSpendToken = null) {
      if (count < 1 || count > 100) {
        throw { code: 'Validation', data: 'Batch size must be between 1 and 100' } satisfies StudioError
      }
      const estimate = await this.estimateCost(recipe)
      const total = estimate.totalAnlas * count
      const batchEst: CostEstimate = {
        totalAnlas: total,
        lineItems: total === 0
          ? [{ label: 'Opus Free', quantity: count, unitAnlas: 0, totalAnlas: 0 }]
          : [{ label: 'Generation', quantity: count, unitAnlas: estimate.totalAnlas, totalAnlas: total }],
        allowPaidSpendToken: total > 0 ? `preview-confirm-${total}-${count}` : null,
      }
      if (
        settings.anlasGuardrailEnabled
        && batchEst.totalAnlas > 0
        && allowPaidSpendToken !== batchEst.allowPaidSpendToken
      ) {
        emit('GuardrailConfirmationRequired', batchEst)
        throw { code: 'GuardrailConfirmationRequired', data: batchEst } satisfies StudioError
      }
      const created: QueueItem[] = Array.from({ length: count }, () => ({
        id: previewId('q'),
        recipe: structuredClone(recipe),
        resolved: null,
        status: 'Paused',
        estimatedAnlas: estimate.totalAnlas,
        error: null,
        sweepId: null,
        archivedImageIds: [],
        createdAt: Math.floor(Date.now() / 1000),
      }))
      queue = [...queue, ...created]
      emit('QueueUpdated', [...queue])
      return created
    },
    async enqueueXySweep(spec, allowPaidSpendToken = null) {
      const estimate = await this.estimateXyCost(spec)
      if (
        settings.anlasGuardrailEnabled
        && estimate.totalAnlas > 0
        && allowPaidSpendToken !== estimate.allowPaidSpendToken
      ) {
        emit('GuardrailConfirmationRequired', estimate)
        throw { code: 'GuardrailConfirmationRequired', data: estimate } satisfies StudioError
      }
      const sweepId = previewId('xy')
      const count = spec.x.values.length * (spec.y ? spec.y.values.length : 1)
      const created: QueueItem[] = Array.from({ length: count }, () => ({
        id: previewId('q'),
        recipe: structuredClone(spec.recipe),
        resolved: null,
        status: 'Paused',
        estimatedAnlas: Math.floor(estimate.totalAnlas / Math.max(1, count)),
        error: null,
        sweepId,
        archivedImageIds: [],
        createdAt: Math.floor(Date.now() / 1000),
      }))
      queue = [...queue, ...created]
      emit('QueueUpdated', [...queue])
      return created
    },
    async listQueue() {
      return [...queue]
    },
    async pauseQueue() {
      queue = queue.map((item) => (item.status === 'Pending' ? { ...item, status: 'Paused' } : item))
      emit('QueueUpdated', [...queue])
      return [...queue]
    },
    async resumeQueue() {
      queue = queue.map((item) => (item.status === 'Paused' ? { ...item, status: 'Pending' } : item))
      emit('QueueUpdated', [...queue])
      return [...queue]
    },
    async cancelQueueItem(id) {
      const found = queue.some((item) => item.id === id)
      if (!found) throw { code: 'NotFound', data: 'Queue item' } satisfies StudioError
      queue = queue.map((item) => (item.id === id ? { ...item, status: 'Cancelled' } : item))
      emit('QueueUpdated', [...queue])
      return [...queue]
    },
    async retryQueueItem(id) {
      const found = queue.some((item) => item.id === id)
      if (!found) throw { code: 'NotFound', data: 'Queue item' } satisfies StudioError
      queue = queue.map((item) => (item.id === id ? { ...item, status: 'Pending', error: null } : item))
      emit('QueueUpdated', [...queue])
      return [...queue]
    },
    async removeQueueItem(id) {
      const before = queue.length
      queue = queue.filter((item) => item.id !== id)
      if (queue.length === before) throw { code: 'NotFound', data: 'Queue item' } satisfies StudioError
      emit('QueueUpdated', [...queue])
      return [...queue]
    },
    async clearFinishedQueue() {
      queue = queue.filter((item) => !['Completed', 'Failed', 'Cancelled'].includes(item.status))
      emit('QueueUpdated', [...queue])
      return [...queue]
    },
    async prepareVibeFromImage(imageBase64, name, informationExtracted, strength) {
      const dataUrl = imageBase64.startsWith('data:')
        ? imageBase64
        : `data:image/png;base64,${imageBase64}`
      return {
        id: previewId('vibe'),
        name: name.trim() || 'Vibe',
        imageBase64: dataUrl.split(',')[1] ?? imageBase64,
        thumbnail: dataUrl,
        encodings: [],
        informationExtracted,
        strength,
        mask: null,
        enabled: true,
      }
    },
    async importVibeFile() {
      throw { code: 'PreviewOnly' } satisfies StudioError
    },
    async exportVibeBundle(vibes, asBundle) {
      return JSON.stringify(asBundle ? { identifier: 'novelai-vibe-transfer-bundle', vibes } : vibes[0])
    },
    async reverseImportImage() {
      throw { code: 'PreviewOnly' } satisfies StudioError
    },
    async listArchivedImages(params = {}) {
      let items = [...archived]
      if (params.starredOnly) items = items.filter((img) => img.starred)
      if (params.model) items = items.filter((img) => img.model === params.model)
      if (params.tag) {
        const needle = params.tag.toLowerCase()
        items = items.filter((img) => img.tags.some((t) => t.toLowerCase() === needle))
      }
      if (params.searchQuery?.trim()) {
        const needle = params.searchQuery.trim().toLowerCase()
        items = items.filter((img) => img.resolved.prompt.toLowerCase().includes(needle))
      }
      const offset = params.offset ?? 0
      const limit = params.limit ?? 50
      return items.slice(offset, offset + limit)
    },
    async readArchivedImageDataUrl(id) {
      const url = archivedDataUrls.get(id)
      if (!url) throw { code: 'NotFound', data: 'Archived image' } satisfies StudioError
      return url
    },
    async toggleArchivedStar(id, starred) {
      const idx = archived.findIndex((img) => img.id === id)
      if (idx === -1) throw { code: 'NotFound', data: 'Archived image' } satisfies StudioError
      archived[idx] = { ...archived[idx], starred }
      return archived[idx]
    },
    async deleteArchivedImage(id) {
      archived = archived.filter((img) => img.id !== id)
      archivedDataUrls.delete(id)
    },
    async reindexArchive() {
      return archived.length
    },
    async listSnippets() {
      return [...snippets]
    },
    async upsertSnippet(snippet) {
      const saved = { ...snippet, id: snippet.id.trim() || previewId('snip') }
      snippets = [...snippets.filter((s) => s.id !== saved.id), saved]
      return saved
    },
    async deleteSnippet(id) {
      snippets = snippets.filter((s) => s.id !== id)
    },
    async listCharacterCards() {
      return [...characterCards]
    },
    async upsertCharacterCard(card) {
      const saved = { ...card, id: card.id.trim() || previewId('card') }
      characterCards = [...characterCards.filter((c) => c.id !== saved.id), saved]
      return saved
    },
    async deleteCharacterCard(id) {
      characterCards = characterCards.filter((c) => c.id !== id)
    },
    async listWildcards() {
      return [...wildcards]
    },
    async upsertWildcard(wildcard) {
      const saved = { ...wildcard, id: wildcard.id.trim() || previewId('wild') }
      wildcards = [...wildcards.filter((w) => w.id !== saved.id), saved]
      return saved
    },
    async deleteWildcard(id) {
      wildcards = wildcards.filter((w) => w.id !== id)
    },
    async suggestTags(query) {
      const q = query.trim().toLowerCase()
      if (!q) return PREVIEW_TAGS.slice(0, 8)
      return PREVIEW_TAGS.filter((item) => (
        item.tag.toLowerCase().includes(q)
        || item.aliases.some((alias) => alias.toLowerCase().includes(q))
      ))
    },
    async adjustTagWeight(prompt, selectionStart, selectionEnd, delta) {
      return previewAdjustTagWeight(prompt, selectionStart, selectionEnd, delta)
    },
    async listen(event, handler) {
      const receive = (e: Event) => handler((e as CustomEvent).detail)
      events.addEventListener(event, receive)
      return () => events.removeEventListener(event, receive)
    },
  }
}

export function createStudioIpc(): StudioIpc {
  if (typeof window === 'undefined') return createPreviewIpc()
  const host = window as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } }
  return typeof host.__TAURI_INTERNALS__?.invoke === 'function' ? desktop : createPreviewIpc()
}

export const ipc = createStudioIpc()

// Do not render native exceptions or remote bodies (they may contain sensitive input).
export function errorMessage(error: unknown): string {
  switch ((error as StudioError | null)?.code) {
    case 'MissingToken': return '请先添加 API 令牌。'
    case 'InvalidToken': return '请输入以 pst- 开头的完整令牌，不能包含空格。'
    case 'VaultUnavailable': return '无法访问系统凭据库，请解锁后重试。'
    case 'AccountChanged': return '令牌已更换，请重新验证连接。'
    case 'Database': return '无法读写本地设置，请检查磁盘和访问权限。'
    case 'InvalidArchiveDirectory': return '请选择有效的本地文件夹。'
    case 'Unauthorized': return 'NovelAI 拒绝了此令牌，请更新令牌后再试。'
    case 'Network': return '无法连接到 NovelAI，请检查网络后再试。'
    case 'InvalidSubscription': return '无法读取订阅信息，请稍后重试。'
    case 'HttpStatus': return 'NovelAI 服务暂时不可用，请稍后刷新。'
    case 'RateLimited': return '请求过于频繁，请稍后重试。'
    case 'InsufficientAnlas': return 'Anlas 余额不足，无法完成此次请求。'
    case 'GuardrailConfirmationRequired': return '此操作需要消耗 Anlas，请确认消费明细后再继续。'
    case 'Validation': return `参数校验未通过：${(error as { data: string }).data}`
    case 'Protocol': return `协议解析失败：${(error as { data: string }).data}`
    case 'NoMetadata': return '未在该图片中检测到 NovelAI 生成元数据。'
    case 'NotFound': return '未找到请求的目标资源。'
    case 'Io': return '本地文件读写失败，请检查目录权限与磁盘空间。'
    case 'MaybeProcessed': return '连接在服务端响应前中断，请求可能已扣费，已停止自动重试。'
    case 'PreviewOnly': return '浏览器预览无法验证订阅，请在桌面应用中连接。'
    case 'NotImplemented': return '当前功能尚未启用。'
    default: return '操作未完成，请重试。'
  }
}
