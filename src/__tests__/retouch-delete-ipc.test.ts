import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPreviewIpc, createStudioIpc, type StudioIpc } from '../lib/ipc'
import * as preview from '../lib/previewRetouch'
import { createDefaultRecipe } from '../lib/recipe'
import type { RetouchDraft } from '../types/retouch'

afterEach(() => {
  clearMocks()
  vi.useRealTimers()
})

function draft(sourceId: string, count = 1): RetouchDraft {
  return {
    requestId: crypto.randomUUID(), sourceId, tool: 'variation', count,
    prompt: 'sunset', negativePrompt: '', seed: 21, strength: 0.65, emotion: 'happy',
    defry: 2, scale: 4, sketch: false, blend: false, selection: null,
  }
}

async function submit(client: StudioIpc, edit: RetouchDraft) {
  const price = await client.retouch.estimate(edit)
  const job = await client.retouch.enqueue(edit, price.allowPaidSpendToken)
  await vi.runAllTimersAsync()
  const row = (await client.listQueue()).find(item => item.id === job.id)!
  expect(row.status).toBe('Completed')
  return row.archivedImageIds
}

async function fixture(client = createPreviewIpc()) {
  vi.useFakeTimers()
  const recipe = { ...createDefaultRecipe(), prompt: 'lake', seed: 7 }
  const price = await client.estimateCost(recipe)
  await client.enqueueGeneration(recipe, 1, price.allowPaidSpendToken)
  await vi.runAllTimersAsync()
  const [source] = await client.listArchivedImages()
  const edit = draft(source.id, 3)
  const ids = await submit(client, edit)
  return { client, api: client.retouch, source, edit, ids }
}

describe('微调历史永久删除', () => {
  it('桌面只传选中的编号，失败不拆批、不重试或转用普通图库删除', async () => {
    const invoke = vi.fn().mockRejectedValueOnce({ code: 'Validation' })
    mockIPC(invoke)
    const client = createStudioIpc()
    const ids = ['one', 'two']
    await expect(client.retouch.deleteVersions(ids)).rejects.toMatchObject({ code: 'Validation' })
    expect(invoke.mock.calls).toEqual([['delete_retouch_versions', { ids }]])
  })

  it('一次删除已入图库及未入图库的版本，保留原图、同组其他结果和可以继续编辑的子分支', async () => {
    const { client, api, source, edit, ids } = await fixture()
    const [parent, hidden, sibling] = ids
    const [child] = await submit(client, draft(parent))
    await api.setGallery([parent, sibling], true)
    await client.toggleArchivedStar(parent, true)
    await client.toggleArchivedStar(sibling, true)
    const history = await api.history(source.id)
    const queue = structuredClone(await client.listQueue())
    const url = await client.readArchivedImageDataUrl(child)
    await expect(client.deleteArchivedImage(parent, true)).rejects.toMatchObject({ code: 'Validation' })
    await api.deleteVersions([parent, hidden, parent])
    await client.reindexArchive()
    expect(await api.history(source.id)).toEqual(history.filter(v => [child, sibling].includes(v.image.id)))
    expect((await client.listArchivedImages()).map(image => image.id)).toEqual([sibling, source.id])
    expect((await client.listArchivedImages({ starredOnly: true })).map(image => image.id)).toEqual([sibling])
    for (const id of [parent, hidden]) {
      await expect(api.source(id)).rejects.toMatchObject({ code: 'NotFound' })
      await expect(api.version(id)).rejects.toMatchObject({ code: 'NotFound' })
      await expect(client.readArchiveThumbnail(id)).rejects.toMatchObject({ code: 'NotFound' })
      await expect(client.readArchivedImageDataUrl(id)).rejects.toMatchObject({ code: 'NotFound' })
      await expect(client.getArchivedRecipe(id)).rejects.toMatchObject({ code: 'NotFound' })
    }
    expect(await client.readArchivedImageDataUrl(child)).toBe(url)
    expect(await client.listQueue()).toEqual(queue)
    await client.clearFinishedQueue()
    await expect(api.enqueue(edit)).rejects.toMatchObject({ code: 'MaybeProcessed' })
    expect(await client.listQueue()).toHaveLength(0)
    const [next] = await submit(client, draft(child))
    expect(await api.version(next)).toMatchObject({ rootId: source.id, sourceId: child })
  })

  it('先校验整批编号，空选不变，普通图、过期编号、路径和跨目录版本都不导致部分删除', async () => {
    const { client, api, source, ids: [first, stale] } = await fixture()
    await api.setGallery([first], true)
    await api.deleteVersions([stale])
    const history = await api.history()
    const gallery = await client.listArchivedImages()
    await api.deleteVersions([])
    for (const invalid of [source.id, stale, history[0].image.path, '../outside.png']) {
      await expect(api.deleteVersions([first, invalid])).rejects.toMatchObject({ code: 'NotFound' })
    }
    const { settings } = await client.getBootstrapState()
    await client.updateSettings({ ...settings, archiveDir: '/Preview/Other' })
    const { ids: [other] } = await fixture(client)
    await expect(api.deleteVersions([other, first])).rejects.toMatchObject({ code: 'NotFound' })
    expect(await api.history()).toHaveLength(3)
    await client.updateSettings(settings)
    expect(await api.history()).toEqual(history)
    expect(await client.listArchivedImages()).toEqual(gallery)
    expect(await client.readArchiveThumbnail(first)).toBeTruthy()
  })

  it('正在排队、暂停或执行的微调保护其起点，完成归档后允许删除', async () => {
    const { client, api, ids: [parent, sibling, independent] } = await fixture()
    const edit = draft(parent)
    const price = await api.estimate(edit)
    const job = await api.enqueue(edit, price.allowPaidSpendToken)
    const blocked = async (status: string) => {
      expect((await client.listQueue()).find(row => row.id === job.id)?.status).toBe(status)
      await expect(api.deleteVersions([sibling, parent])).rejects.toMatchObject({
        code: 'Validation', data: expect.stringContaining('队列任务'),
      })
      expect(await api.source(sibling)).toMatchObject({ id: sibling })
    }
    await blocked('Pending')
    await client.pauseQueue()
    await blocked('Paused')
    await api.deleteVersions([independent])
    await client.resumeQueue(price.allowPaidSpendToken)
    await vi.advanceTimersByTimeAsync(10)
    await blocked('Running')
    await vi.runAllTimersAsync()
    await api.deleteVersions([sibling, parent])
    expect(await api.history()).toMatchObject([{ sourceId: parent }])
  })

  it('仅本地恢复的任务保护其起点和已经归档的部分结果', async () => {
    // Preview jobs normally publish all outputs at once. Simulate a native
    // interrupted archive while keeping the preview's real version lineage.
    let recovering = ''
    const create = preview.createPreviewRetouch
    vi.spyOn(preview, 'createPreviewRetouch').mockImplementation(host => create({
      ...host,
      queue: () => host.queue().map(row => row.id === recovering
        ? { ...row, status: 'MaybeProcessed' as const, localRetryOnly: true } : row),
    }))
    const { client, api, ids: [parent, sibling] } = await fixture()
    const [child] = await submit(client, draft(parent))
    recovering = (await api.version(child))!.groupId
    for (const id of [parent, child]) {
      await expect(api.deleteVersions([id])).rejects.toMatchObject({ code: 'Validation' })
    }
    await api.deleteVersions([sibling])
    recovering = ''
    await api.deleteVersions([parent, child])
    expect(await api.history()).toHaveLength(1)
  })
})
