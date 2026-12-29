import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPreviewIpc, createStudioIpc, type StudioIpc } from '../lib/ipc'
import { createDefaultRecipe } from '../lib/recipe'
import type { RetouchDraft, RetouchTool, AssistantRequest } from '../types/retouch'
import type { CostEstimate } from '../types/domain'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const recipe = { ...createDefaultRecipe(), prompt: 'moonlight, water', seed: 21, width: 832, height: 1216 }
async function fixture() {
  vi.useFakeTimers()
  const client = createPreviewIpc()
  const { allowPaidSpendToken } = await client.estimateCost(recipe)
  await client.enqueueGeneration(recipe, 1, allowPaidSpendToken)
  await vi.runAllTimersAsync()
  const [source] = await client.listArchivedImages()
  return { client, source, api: client.retouch }
}

function draft(sourceId: string, tool: RetouchTool = 'inpaint'): RetouchDraft {
  const local = tool === 'inpaint' || tool === 'focus'
  return {
    sourceId, requestId: crypto.randomUUID(), tool, prompt: 'starlight', negativePrompt: '',
    seed: 0, strength: 0.8, defry: 2, emotion: 'happy', scale: 4, sketch: false, blend: false,
    count: tool === 'variation' ? 3 : 1,
    selection: local ? { width: 832, height: 1216, paint: [[3361, 30]], protect: [[3368, 1]] } : null,
  }
}

async function submit(client: StudioIpc, edit: RetouchDraft) {
  const { allowPaidSpendToken } = await client.retouch.estimate(edit)
  const row = await client.retouch.enqueue(edit, allowPaidSpendToken)
  await vi.runAllTimersAsync()
  return (await client.listQueue()).find(q => q.id === row.id)!
}

describe('微调的桌面 IPC', () => {
  it('仅按命令和归档编号交互，不从工作台传入任意文件或附图', async () => {
    const invoke = vi.fn().mockResolvedValue(null)
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke })
    const { retouch, preview } = createStudioIpc()
    expect(preview).toBe(false)
    const edit = draft('source')
    const request: AssistantRequest = {
      mode: 'analyze', requestId: crypto.randomUUID(), sourceId: 'source', sessionId: null,
      consent: true, message: '', points: [], region: null,
    }
    await retouch.ask(request)
    await retouch.cancel(null, request.requestId)
    await retouch.estimate(edit)
    await retouch.enqueue(edit, 'mock-approval')
    await retouch.history()
    await retouch.version('child')
    await retouch.source('source')
    await retouch.setGallery(['child'], true)
    expect(invoke.mock.calls.map(args => args.slice(0, 2))).toEqual([
      ['ask_assistant', { request }], ['cancel_assistant', { sessionId: null, requestId: request.requestId }],
      ['estimate_retouch_cost', { draft: edit }], ['enqueue_retouch', { draft: edit, allowPaidSpendToken: 'mock-approval' }],
      ['retouch_history', { rootId: null, limit: 50, offset: 0 }], ['retouch_version', { id: 'child' }],
      ['retouch_source', { id: 'source' }], ['set_retouch_gallery', { ids: ['child'], inGallery: true }],
    ])
  })
})

describe('微调模拟工作流', () => {
  it('十个工具和草图均按付费预估，每个请求只建一个队列项，不抢普通画布', async () => {
    const { client, source, api } = await fixture()
    const indexed = vi.fn(), frame = vi.fn()
    await client.listen('ArchiveIndexed', indexed)
    await client.listen('DenoisingFrame', frame)
    const tools: RetouchTool[] = ['inpaint', 'focus', 'emotion', 'cleanup', 'enhance', 'variation', 'upscale',
      'background', 'lineArt', 'lineArt', 'colorize']
    for (const [i, tool] of tools.entries()) {
      const edit = { ...draft(source.id, tool), sketch: i === 9 }
      const price = await api.estimate(edit)
      expect(price.totalAnlas).toBeGreaterThan(0)
      expect(price.lineItems.reduce((sum, line) => sum + line.totalAnlas, 0)).toBe(price.totalAnlas)
      await expect(api.enqueue(edit)).rejects.toMatchObject({ code: 'GuardrailConfirmationRequired', data: price })
      const row = await submit(client, edit)
      expect(row.status).toBe('Completed')
      const group = (await api.history(source.id)).filter(version => version.groupId === row.id)
      expect(group.map(v => v.image.id)).toEqual(row.archivedImageIds)
      expect(group).toHaveLength(tool === 'background' || tool === 'variation' ? 3 : 1)
      expect(group[0]).toMatchObject({ draft: edit, inGallery: false, rootId: source.id })
      expect(group[0].image).not.toHaveProperty('recipe')
    }
    expect(await client.listQueue()).toHaveLength(tools.length + 1)
    expect(await client.listArchivedImages()).toEqual([source])
    expect(indexed).not.toHaveBeenCalled()
    expect(frame).not.toHaveBeenCalled()
  })

  it('校验空选区、保护笔、尺寸、非法行程和不适用的整图保护', async () => {
    const { source, api } = await fixture()
    const edit = draft(source.id)
    for (const selection of [null, { ...edit.selection!, width: 860 }, { ...edit.selection!, paint: [] },
      { ...edit.selection!, protect: [[3358, 100]] }, { ...edit.selection!, paint: [[0, 4], [2, 6]] },
      { ...edit.selection!, paint: [[832 * 1216, 1]] }]) {
      await expect(api.estimate({ ...edit, selection } as RetouchDraft)).rejects.toMatchObject({ code: 'Validation' })
    }
    const fine = { ...edit, selection: { ...edit.selection!, paint: [[33, 30] as [number, number]] } }
    await expect(api.estimate(fine)).rejects.toMatchObject({ code: 'Validation', data: expect.stringContaining('缩放后为空') })
    await expect(api.estimate({ ...fine, tool: 'focus' })).resolves.toMatchObject({ totalAnlas: expect.any(Number) })
    for (const change of [{ tool: 'enhance' }, { tool: 'cleanup', selection: null, blend: true },
      { strength: 0 }, { count: 2 }, { seed: -1 }, { requestId: 'not-an-id' }]) {
      await expect(api.enqueue({ ...edit, ...change } as RetouchDraft)).rejects.toMatchObject({ code: 'Validation' })
    }
  })

  it('确认绑定选区、融合权限和账户。相同请求幂等，清空队列也不会补发', async () => {
    const { source, api, client } = await fixture()
    const edit = draft(source.id)
    const { allowPaidSpendToken: token } = await api.estimate(edit)
    for (const change of [{ blend: true }, { prompt: 'other' }, { selection: { ...edit.selection!, protect: [] } }]) {
      await expect(api.enqueue({ ...edit, ...change }, token)).rejects.toMatchObject({ code: 'GuardrailConfirmationRequired' })
    }
    await client.clearApiToken()
    await expect(api.enqueue(edit, token)).rejects.toMatchObject({ code: 'GuardrailConfirmationRequired' })
    const fresh = await api.estimate(edit)
    const [a, b] = await Promise.all([api.enqueue(edit, fresh.allowPaidSpendToken), api.enqueue(edit, fresh.allowPaidSpendToken)])
    expect(a.id).toBe(b.id)
    await expect(api.enqueue({ ...edit, blend: true })).rejects.toMatchObject({ code: 'Validation' })
    await vi.runAllTimersAsync()
    await client.clearFinishedQueue()
    await expect(api.enqueue(edit, fresh.allowPaidSpendToken)).rejects.toMatchObject({ code: 'MaybeProcessed' })
    expect(await client.listQueue()).toHaveLength(0)
    expect(await api.history()).toHaveLength(1)
  })

  it('保留所有分支，先按展示状态过滤再分页，移回历史不影响收藏', async () => {
    const { client, api, source } = await fixture()
    const [base] = (await submit(client, draft(source.id))).archivedImageIds
    const [star] = (await submit(client, { ...draft(base), prompt: 'star clip' })).archivedImageIds
    const [bow] = (await submit(client, { ...draft(base), prompt: 'bow clip' })).archivedImageIds
    await client.toggleArchivedStar(star, true)
    await client.toggleArchivedStar(bow, true)
    await api.setGallery([star], true)
    await client.clearFinishedQueue()
    await client.reindexArchive()
    const page = async (offset: number) => (await client.listArchivedImages({ limit: 1, offset })).map(v => v.id)
    expect(await page(0)).toEqual([star])
    expect(await page(1)).toEqual([source.id])
    expect(await client.listArchivedImages({ searchQuery: 'bow' })).toHaveLength(0)
    expect((await client.listArchivedImages({ starredOnly: true })).map(i => i.id)).toEqual([star])
    expect((await api.history(source.id, 1, 1))[0].image.id).toBe(star)
    await expect(api.setGallery([bow, source.id], true)).rejects.toMatchObject({ code: 'Validation' })
    expect((await api.version(bow))?.inGallery).toBe(false)
    await api.setGallery([star, bow], true)
    await client.deleteArchivedImage(star, false)
    await expect(client.deleteArchivedImage(bow, true)).rejects.toMatchObject({ code: 'Validation' })
    await api.setGallery([bow], false)
    await client.deleteArchivedImage(source.id, true)
    expect(await client.listArchivedImages()).toHaveLength(0)
    expect((await api.history()).map(i => i.image.id)).toEqual([bow, star, base])
    expect(await api.version(star)).toMatchObject({ rootId: source.id, sourceId: base, inGallery: false, image: { starred: true } })
    expect((await submit(client, draft(bow))).status).toBe('Completed')
    expect(await api.history(source.id)).toHaveLength(4)
  })

  it('普通生成和微调共同暂停、核价、依次出队，凭据变动使混合确认失效', async () => {
    const { client, api, source } = await fixture()
    await client.clearFinishedQueue()
    await client.pauseQueue()
    const price = await client.estimateCost(recipe)
    await client.enqueueGeneration(recipe, 1, price.allowPaidSpendToken)
    const edit = draft(source.id, 'enhance')
    const quote = await api.estimate(edit)
    await api.enqueue(edit, quote.allowPaidSpendToken)
    const approvals: CostEstimate[] = []
    await client.listen('GuardrailConfirmationRequired', estimate => approvals.push(estimate))
    await expect(client.resumeQueue(quote.allowPaidSpendToken)).rejects.toMatchObject({ code: 'GuardrailConfirmationRequired' })
    expect(approvals[0].totalAnlas).toBe(price.totalAnlas + quote.totalAnlas)
    await client.clearApiToken()
    await expect(client.resumeQueue(approvals[0].allowPaidSpendToken)).rejects.toMatchObject({ code: 'GuardrailConfirmationRequired' })
    await client.resumeQueue(approvals[1].allowPaidSpendToken)
    await vi.advanceTimersByTimeAsync(10)
    expect((await client.listQueue()).map(row => row.status)).toEqual(['Running', 'Pending'])
    await vi.runAllTimersAsync()
    expect((await client.listQueue()).map(row => row.status)).toEqual(['Completed', 'Completed'])
    expect(await api.history()).toHaveLength(1)
    expect(await client.listArchivedImages()).toHaveLength(2)
  })

  it('模拟助手只响应已同意的本图会话。取消或换图后不能沿用旧会话', async () => {
    const { client, source, api } = await fixture()
    const request: AssistantRequest = {
      requestId: crypto.randomUUID(), sourceId: source.id, message: '', sessionId: null,
      consent: true, mode: 'analyze', points: [], region: null,
    }
    await expect(api.ask({ ...request, consent: false })).rejects.toMatchObject({ code: 'Validation' })
    const analysis = await api.ask(request)
    expect(analysis.message).toContain('模拟')
    const sessionId = analysis.sessionId
    const locate: AssistantRequest = {
      ...request, sessionId, mode: 'locate', requestId: crypto.randomUUID(),
      points: [{ x: 0.2, y: 0.2, exclude: false }, { x: 0.25, y: 0.15, exclude: true }],
    }
    const result = await api.ask(locate)
    expect(result.region?.box[2]).toBeLessThan(0.25)
    const [other] = (await submit(client, draft(source.id))).archivedImageIds
    await expect(api.ask({ ...locate, requestId: crypto.randomUUID(), sourceId: other })).rejects.toMatchObject({ code: 'Validation' })
    await api.cancel(sessionId, locate.requestId)
    await expect(api.ask({ ...locate, requestId: crypto.randomUUID() })).rejects.toMatchObject({ code: 'Validation' })
    expect(await client.listQueue()).toHaveLength(2)
  })

  it('切换图库后不能按旧编号读取、收藏或删除，也不派发已离开目录的任务', async () => {
    const { source, client, api } = await fixture()
    const edit = draft(source.id)
    const { settings } = await client.getBootstrapState()
    const { allowPaidSpendToken } = await api.estimate(edit)
    const row = await api.enqueue(edit, allowPaidSpendToken)
    await client.updateSettings({ ...settings, archiveDir: '/Preview/Another' })
    expect(await client.listArchivedImages()).toEqual([])
    for (const operation of [
      () => client.readArchiveThumbnail(source.id), () => client.readArchivedImageDataUrl(source.id),
      () => client.getArchivedRecipe(source.id), () => client.toggleArchivedStar(source.id, true),
      () => client.deleteArchivedImage(source.id, true), () => api.estimate(edit),
    ]) await expect(operation()).rejects.toMatchObject({ code: 'NotFound' })
    await vi.runAllTimersAsync()
    expect((await client.listQueue()).find(q => q.id === row.id)?.status).toBe('Failed')
    await expect(client.updateSettings({ ...settings, archiveDir: '/Preview/Archive/.nai-retouch' }))
      .rejects.toMatchObject({ code: 'InvalidArchiveDirectory' })
    await client.updateSettings(settings)
    expect(await client.listArchivedImages()).toEqual([source])
    expect(await client.reindexArchive()).toBe(0)
    expect(await api.history()).toEqual([])
  })

  it('聚焦只放大观察范围，导演工具输出保留非网格尺寸，独立放大提高分辨率', async () => {
    const { source, client, api } = await fixture()
    const focus = await submit(client, draft(source.id, 'focus'))
    expect(await api.source(focus.archivedImageIds[0])).toMatchObject({ width: source.width, height: source.height })
    const large = await submit(client, draft(source.id, 'upscale'))
    const scaled = await api.source(large.archivedImageIds[0])
    expect(scaled.width * scaled.height).toBe(source.width * source.height * 4)
    const clean = await submit(client, draft(scaled.id, 'cleanup'))
    const director = await client.getArchivedRecipe(clean.archivedImageIds[0])
    expect(await api.source(clean.archivedImageIds[0])).toMatchObject({ width: director.width, height: director.height })
    expect(director.width % 64).not.toBe(0)
  })

})
