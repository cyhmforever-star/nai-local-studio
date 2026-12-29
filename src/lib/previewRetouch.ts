// Browser-only fixtures. The desktop bridge has no route to these sessions,
// quotes or images. Never infer a real subscription, detection or spend here.
import type { ArchiveEntry, ArchivedImage, CostEstimate, CostLineItem, GenerationRecipe, QueueItem, StudioError } from '../types/domain'
import type { AssistantReply, AssistantRequest, Region, RetouchDraft, RetouchIpc, RetouchVersion } from '../types/retouch'
import { computeEffectiveState, MAX_PIXELS, MAX_SEED, modelDisplayName, nearestGrid64, previewUnitAnlas } from './recipe'
import { focusBounds, hasSelection, shapeFromRegion, subtract } from './retouchMask'
import { bindPreviewToken } from './previewPricing'

function invalid(data: string): never {
  throw { code: 'Validation', data } satisfies StudioError
}

function jobId(requestId: string) {
  if (!/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(requestId)) {
    invalid('微调请求编号无效')
  }
  if (/^[0-]+$/.test(requestId)) invalid('微调请求编号无效')
  return 'rt-' + requestId.replaceAll('-', '').toLowerCase()
}

function localSize(draft: RetouchDraft, source: ArchiveEntry) {
  const { selection, tool } = draft
  if (!hasSelection(selection) || selection.width !== source.width || selection.height !== source.height) {
    invalid('请在当前作品上选择需要修改的区域，保护范围除外。')
  }
  const { width, height, x, y } = (tool === 'focus' && focusBounds(selection))
    || { width: source.width, height: source.height, x: 0, y: 0 }
  const w = Math.ceil(width / 64) * 64
  const h = Math.ceil(height / 64) * 64
  const budget = tool === 'focus' && width * height * 5 < 1_048_576 * 4 ? 1_048_576
    : w * h > MAX_PIXELS ? MAX_PIXELS : 0
  const fit = (a: number, b: number) => Math.min(budget / 64, Math.max(64, Math.floor(Math.sqrt(budget * a / b) / 64) * 64))
  const size = budget ? { width: fit(width, height), height: fit(height, width) } : { width: w, height: h }

  // Match retouch_pixels::Mask. Reject strokes that vanish on the latent grid,
  // even if they contain a nonzero number of source pixels after protection.
  const cols = size.width / 8, rows = size.height / 8
  const spans = subtract(selection.paint, selection.protect)
  const center = (i: number, side: number, cells: number) => Math.floor((2 * i + 1) * side / (2 * cells))
  const empty = () => invalid('选区缩放后为空，请扩大选区或使用聚焦重绘。')
  let run = 0
  for (let row = 0, previousY = -1; row < rows; row++) {
    const sy = y + center(row, height, rows)
    if (sy === previousY) continue
    previousY = sy
    for (let col = 0; col < cols; col++) {
      const i = sy * source.width + x + center(col, width, cols)
      while (run < spans.length && spans[run][0] + spans[run][1] <= i) run++
      if (run === spans.length) return empty()
      if (spans[run][0] <= i) return size
    }
  }
  return empty()
}

const names = {
  inpaint: '局部重绘', focus: '聚焦重绘', cleanup: '杂物清理', emotion: '表情调整',
  enhance: '画面增强', variation: '相似变体', background: '背景移除',
  upscale: '高清放大', lineArt: '线稿', colorize: '自动上色',
}

export interface PreviewJob {
  id: string
  draft: RetouchDraft
  recipe: GenerationRecipe
  lines: CostLineItem[]
  price: number
  rootId: string
  dir: string
  roles: string[]
  usePaid: boolean
}

function prepare(draft: RetouchDraft, source: ArchivedImage, rootId: string, dir: string): PreviewJob {
  const id = jobId(draft.requestId)
  const { tool, seed, strength, count, defry } = draft
  const local = tool === 'inpaint' || tool === 'focus'
  const redraw = local || tool === 'enhance' || tool === 'variation'
  if (!Object.hasOwn(names, tool) || Math.max(source.width, source.height) > 65_536 || source.width * source.height > 64 * 1024 * 1024) invalid('图片或微调工具无效。')
  if (!Number.isInteger(count) || count < 1 || count > (tool === 'variation' ? 4 : 1)) invalid('微调张数超出范围。')
  if (seed != null && (!Number.isInteger(seed) || seed < 0 || seed > MAX_SEED)) invalid('种子超出范围。')
  if (!Number.isInteger(defry) || defry < 0 || ((tool === 'emotion' || tool === 'colorize') && defry > 5)) invalid('调整程度超出范围。')
  if (tool === 'emotion' && !['neutral', 'happy', 'sad', 'angry', 'scared', 'surprised', 'embarrassed', 'excited', 'smug', 'confused'].includes(draft.emotion)) {
    invalid('请选择支持的表情。')
  }
  if (!local && (draft.selection || draft.blend)) invalid('整图工具不适用局部保护。')
  if (redraw && (!Number.isFinite(strength) || strength < 0.01 || strength > (local ? 1 : 0.99))) invalid('重绘强度超出范围。')

  const { width, height, model } = source
  const original = computeEffectiveState(source.recipe)
  const recipe: GenerationRecipe = {
    ...source.recipe, width, height, model, steps: original.effectiveSteps, sampler: original.effectiveSampler,
    effort: model === 'nai-diffusion-5-full-medium' ? 'medium' : 'high',
    prompt: redraw ? draft.prompt : source.resolved.prompt,
    negativePrompt: redraw ? draft.negativePrompt : source.resolved.negativePrompt,
    promptGroup: undefined,
    characters: structuredClone(source.resolved.characters),
    negativeVerbatim: true, furryMode: false, autoText: false, transparent: false,
    img2img: null, vibes: [], preciseReferences: [], snippetIds: [],
    seed: redraw ? seed : source.seed, nSamples: count, qualityTags: 'none', ucPreset: 'none',
  }
  let label = tool === 'lineArt' && draft.sketch ? '草图' : names[tool]
  let unitAnlas: number
  const area = width * height
  if (redraw) {
    if (local && model === 'nai-diffusion-5-curated') recipe.model = 'nai-diffusion-4-5-curated'
    const size = local ? localSize(draft, source) : { width: nearestGrid64(width), height: nearestGrid64(height) }
    Object.assign(recipe, size)
    const effective = computeEffectiveState(recipe)
    if ((!local && area > MAX_PIXELS) || effective.pixels > MAX_PIXELS || recipe.characters.length > effective.maxCharacters) invalid('作品尺寸或角色数量超过当前模型上限。')
    label += ' · ' + modelDisplayName(recipe.model) + ' · ' + size.width + '×' + size.height
    if (local && model === 'nai-diffusion-5-curated') label += ' · V5 Curated 局部使用 V4.5 Curated'
    unitAnlas = previewUnitAnlas(effective, strength)
  } else if (tool === 'upscale') {
    if (draft.scale !== 4 || area > MAX_PIXELS) invalid('不支持的放大规格。')
    label += ' · V5 Curated · 按原图 ' + width + '×' + height + ' 面积估算'
    unitAnlas = area <= 1_048_576 ? 1 : area <= 1_747_627 ? 2 : area <= 2_446_678 ? 3 : 4
  } else {
    const budget = area < 1_011_712 ? 1_048_576 : Math.min(area, 3_143_728)
    const ratio = Math.sqrt(budget / area)
    const pixels = Math.floor(width * ratio) * Math.floor(height * ratio)
    unitAnlas = previewUnitAnlas({ pixels, effectiveSteps: 28, effectiveMedium: false, effectiveV5: false }, 1)
    if (!pixels || Math.floor(Math.max(width, height) * ratio) > 65536) invalid('长宽比超出导演工具的处理范围。')
    label += ' · 导演工具 ' + Math.floor(width * ratio) + '×' + Math.floor(height * ratio)
    recipe.width = Math.floor(width * ratio)
    recipe.height = Math.floor(height * ratio)
  }
  const quantity = tool === 'background' ? 3 : count
  const lines = [{ label: label + '（预估）', quantity, unitAnlas, totalAnlas: unitAnlas * quantity }]
  if (tool === 'background') lines.push({ label: '背景移除附加费估算', quantity: 1, unitAnlas: 5, totalAnlas: 5 })
  const price = lines.reduce((sum, line) => sum + line.totalAnlas, 0)
  const roles = tool === 'background' ? ['原图抠像', '生成补全', '融合']
    : Array.from({ length: count }, (_, i) => '结果 ' + (i + 1))
  return { id, draft, recipe, lines, price, rootId, dir, roles, usePaid: false }
}

function mockRegion(request: AssistantRequest, source: ArchiveEntry): Region | null {
  if (!request.points.length) return request.region ?? { box: [0.52, 0.19, 0.8, 0.42] }
  const targets = request.points.filter(p => !p.exclude)
  if (!targets.length) return null
  const xs = targets.map(p => p.x)
  const ys = targets.map(p => p.y)
  for (const reach of [0.08, 0.03, 0.01]) {
    const region: Region = { box: [
      Math.max(0, Math.min(...xs) - reach), Math.max(0, Math.min(...ys) - reach),
      Math.min(1, Math.max(...xs) + reach), Math.min(1, Math.max(...ys) + reach),
    ] }
    if (shapeFromRegion(source, region, request.points)) return region
  }
  return null
}

function mockAssistant(request: AssistantRequest, source: ArchiveEntry, sessionId: string): AssistantReply {
  const { requestId, sourceId, mode } = request
  const region = mockRegion(request, source)
  const base = { requestId, sourceId, sessionId, region }
  if (mode === 'locate') {
    return { ...base, message: region ? '模拟点选范围，请核对。' : '无法确定范围，已保留原选区。', plans: [] }
  }
  const prompt = source.resolved.prompt
  const negativePrompt = source.resolved.negativePrompt
  const plans: AssistantReply['plans'] = [
    { title: '局部提亮', description: '只调整标记范围的光线，保留外部像素。', tool: 'inpaint',
      prompt: [prompt, 'soft glow'].filter(Boolean).join(', '), negativePrompt, strength: 0.55, region, recommended: true },
    { title: '细化轮廓', description: '聚焦小区域，强化选中部分的边缘细节。', tool: 'focus',
      prompt: [prompt, 'fine details'].filter(Boolean).join(', '), negativePrompt, strength: 0.7, region, recommended: false },
  ]
  return {
    ...base, message: '浏览器模拟方案与范围，未调用 agy 或识别画面。请核对选区后再试。',
    plans: request.message.startsWith('直接准备') ? plans.slice(0, 1) : plans,
  }
}

interface PreviewHost {
  dir(): string
  archive(): ArchivedImage[]
  removeArchived(ids: ReadonlySet<string>): void
  queue(): QueueItem[]
  quote(recipe: GenerationRecipe, usePaid?: boolean): CostEstimate
  submit(recipe: GenerationRecipe, token: string | null, usePaid?: boolean): QueueItem
}

export function createPreviewRetouch(host: PreviewHost) {
  const jobs = new WeakMap<GenerationRecipe, PreviewJob>()
  const receipts = new Map<string, string>()
  const versions = new Map<string, Omit<RetouchVersion, 'image'>>()
  const sessions = new Map<string, { sourceId: string; requestId: string }>()
  const seen = new Set<string>()

  function current(image: ArchivedImage) {
    return image.path.slice(0, image.path.lastIndexOf('/')) === host.dir() + (image.isRetouch ? '/.nai-retouch' : '')
  }
  function source(id: string) {
    const row = host.archive().find(image => image.id === id && current(image))
    if (!row) throw { code: 'NotFound', data: 'Archived image' } satisfies StudioError
    return row
  }
  function summary({ recipe: _, ...entry }: ArchivedImage) {
    return entry
  }
  function job(draft: RetouchDraft, usePaid = false) {
    const image = source(draft.sourceId)
    const prepared = prepare(structuredClone(draft), image, versions.get(image.id)?.rootId ?? image.id, host.dir())
    prepared.usePaid = usePaid
    jobs.set(prepared.recipe, prepared)
    return prepared
  }
  function version(image: ArchivedImage) {
    const meta = versions.get(image.id)
    return meta ? structuredClone({ ...meta, image: summary(image) }) : null
  }
  const ipc: RetouchIpc = {
    async estimate(draft, usePaid = false) {
      const prepared = job(draft, usePaid)
      const quote = host.quote(prepared.recipe, usePaid)
      prepared.lines = quote.lineItems
      prepared.price = quote.totalAnlas
      return quote
    },
    async enqueue(draft, token = null, usePaid = false) {
      const id = jobId(draft.requestId)
      const digest = bindPreviewToken(id, usePaid ? JSON.stringify([draft, true]) : JSON.stringify(draft))
      if (receipts.has(id)) {
        if (receipts.get(id) !== digest) invalid('同一编号不能提交不同的修改。')
        const row = host.queue().find(item => item.id === id)
        if (!row) throw { code: 'MaybeProcessed', data: '请求已处理。' } satisfies StudioError
        return structuredClone(row)
      }
      const prepared = job(draft, usePaid)
      const quote = host.quote(prepared.recipe, usePaid)
      prepared.lines = quote.lineItems
      prepared.price = quote.totalAnlas
      const row = host.submit(prepared.recipe, token, usePaid)
      receipts.set(id, digest)
      return structuredClone(row)
    },
    async history(rootId, limit = 50, offset = 0) {
      return host.archive().filter(image => image.isRetouch && current(image)
        && (!rootId || versions.get(image.id)?.rootId === rootId))
        .slice(offset, offset + Math.min(100, limit)).map(image => version(image)!)
    },
    async version(id) { return version(source(id)) },
    async source(id) { return structuredClone(summary(source(id))) },
    async setGallery(ids, inGallery) {
      const rows = ids.map(id => versions.get(source(id).id) ?? invalid('这张作品不是微调结果。'))
      for (const row of rows) row.inGallery = inGallery
    },
    async deleteVersions(ids) {
      if (!Array.isArray(ids)) invalid('请提供待删除的微调版本编号列表。')
      const selected = new Set(ids)
      if (!selected.size) return null
      // Validate the whole batch in the current archive before changing any state.
      const found = new Set<string>()
      const groups = new Set<string>()
      for (const image of host.archive()) {
        if (!selected.has(image.id) || !image.isRetouch || !current(image)) continue
        const meta = versions.get(image.id)
        if (!meta) continue
        found.add(image.id)
        groups.add(meta.groupId)
      }
      if (found.size !== selected.size) throw { code: 'NotFound', data: 'Archived image' } satisfies StudioError
      for (const row of host.queue()) {
        const recovering = 'localRetryOnly' in row && row.localRetryOnly === true
        if (!recovering && !['Pending', 'Running', 'Paused'].includes(row.status)) continue
        const edit = jobs.get(row.recipe)
        if (groups.has(row.id) || (edit && selected.has(edit.draft.sourceId))) {
          invalid('所选微调版本仍有关联的队列任务，请先完成或移除相关任务后再删除。')
        }
      }
      // Keep descendants, completed queue rows and request receipts independent.
      host.removeArchived(selected)
      for (const id of selected) versions.delete(id)
      for (const [id, session] of sessions) if (selected.has(session.sourceId)) sessions.delete(id)
      return null
    },
    async ask(request) {
      if (!request.consent) invalid('请先确认助手的数据和额度提示。')
      if (seen.has(request.requestId) || (request.mode === 'analyze') !== (request.sessionId === null)) invalid('无效的会话请求。')
      if (request.message.length > 4096 || (request.mode === 'discuss' && !request.message.trim())) invalid('请输入简短的修图要求。')
      if (request.points.length > 16 || request.points.some(({ x, y }) => ![x, y].every(n => n >= 0 && n <= 1))
        || (request.mode !== 'locate' && request.points.length > 0)) invalid('请在图内重新点选。')
      const image = source(request.sourceId)
      if (request.region && !shapeFromRegion(image, request.region)) invalid('建议范围无效。')
      const sessionId = request.mode === 'analyze' ? crypto.randomUUID() : request.sessionId
      if (!sessionId || (request.mode !== 'analyze' && sessions.get(sessionId)?.sourceId !== image.id)) {
        invalid('当前作品没有可用会话，请重新分析。')
      }
      seen.add(request.requestId)
      sessions.clear()
      sessions.set(sessionId, { sourceId: image.id, requestId: request.requestId })
      return mockAssistant(request, image, sessionId)
    },
    async cancel(sessionId, requestId) {
      seen.add(requestId)
      for (const [id, session] of sessions) {
        if ((!sessionId || sessionId === id) && requestId === session.requestId) sessions.delete(id)
      }
    },
  }
  return {
    ipc,
    jobs,
    current,
    source,
    visible: (image: ArchivedImage) => current(image) && (!image.isRetouch || versions.get(image.id)?.inGallery === true),
    record(image: ArchivedImage, job: PreviewJob, ordinal: number) {
      versions.set(image.id, {
        sourceId: job.draft.sourceId, rootId: job.rootId, draft: job.draft, inGallery: false,
        groupId: job.id, ordinal, role: job.roles[ordinal],
      })
    },
  }
}
