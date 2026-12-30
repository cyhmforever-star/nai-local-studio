import { StrictMode } from 'react'
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RetouchStudio } from '../components/RetouchStudio'
import { createPreviewIpc } from '../lib/ipc'
import { createDefaultRecipe } from '../lib/recipe'
import { useRetouchAssistant } from '../lib/useRetouchAssistant'
import { useRetouchDraft } from '../lib/useRetouchDraft'
import { useRetouchHistory } from '../lib/useRetouchHistory'
import { useRetouchSubmission } from '../lib/useRetouchSubmission'
import type { CostEstimate, QueueRow } from '../types/domain'
import type { AssistantPlan, AssistantReply, AssistantRequest, RetouchDraft, Selection } from '../types/retouch'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function fixture() {
  vi.useFakeTimers()
  const client = createPreviewIpc()
  const recipe = { ...createDefaultRecipe(), prompt: 'evening sky', seed: 21, width: 832, height: 1216 }
  const { allowPaidSpendToken } = await client.estimateCost(recipe)
  await client.enqueueGeneration(recipe, 1, allowPaidSpendToken)
  await vi.runAllTimersAsync()
  const [initial] = await client.listArchivedImages()
  const props = { client, initial, queue: [] as QueueRow[], account: null, guardrail: true,
    onClose: vi.fn(), onGalleryChange: vi.fn(), onQueueChange: vi.fn() }
  const draft: RetouchDraft = {
    sourceId: initial.id, requestId: crypto.randomUUID(), tool: 'variation', prompt: 'night', negativePrompt: '',
    seed: 0, strength: 0.7, defry: 0, emotion: '', scale: 4, sketch: false, blend: false, count: 3, selection: null,
  }
  const ipc = client.retouch
  async function variants() {
    const estimate = await ipc.estimate(draft)
    await ipc.enqueue(draft, estimate.allowPaidSpendToken)
    await vi.runAllTimersAsync()
    return ipc.history()
  }
  return { props, ipc, initial, client, draft, variants }
}

const button = (name: string | RegExp) => screen.getByRole('button', { name })
const click = (name: string | RegExp) => fireEvent.click(button(name))
const advance = async (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const submit = /提交微调/
const mask: Selection = { width: 832, height: 1216, paint: [[8380, 5]], protect: [[8381, 2]] }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((finish) => { resolve = finish })
  return { promise, resolve }
}

function reply(request: AssistantRequest): AssistantReply {
  return { sourceId: request.sourceId, requestId: request.requestId, sessionId: 'mock', plans: [],
    message: '请确认区域', region: { box: [0.2, 0.2, 0.5, 0.5] } }
}

describe('微调工作台', () => {
  it('工具目录和免费额度说明默认可见，不需要寻找隐藏菜单', async () => {
    const { props } = await fixture()
    render(<RetouchStudio {...props} />)
    click('只用手动工具')
    await advance(200)
    const box = within(screen.getByRole('region', { name: '微调工具箱' }))
    expect(box.getByText('全部十项工具已展开，按用途分组显示。')).toBeVisible()
    expect(box.getAllByRole('button')).toHaveLength(11)
    expect(screen.getByRole('region', { name: '免费额度与费用' })).toHaveTextContent('免费额度')
    expect(screen.getByRole('button', { name: '为什么收费？' })).toBeVisible()
  })

  it('选择与追问仅改变草稿，核对参数并通过保护确认后只生成一次', async () => {
    const { props, ipc, client, initial } = await fixture()
    const ask = vi.spyOn(ipc, 'ask')
    const enqueue = vi.spyOn(ipc, 'enqueue')
    const { rerender } = render(<StrictMode><RetouchStudio {...props} /></StrictMode>)
    await advance()
    expect(ask).not.toHaveBeenCalled()
    click('同意并分析这张图')
    await advance()
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask.mock.calls[0][0]).toMatchObject({ mode: 'analyze', consent: true, sessionId: null, sourceId: initial.id })
    click('给出备选')
    const idea = screen.getByRole('textbox', { name: '我的想法' })
    fireEvent.change(idea, { target: { value: '光线暖一点' } })
    fireEvent.keyDown(idea, { key: 'Enter', ctrlKey: true, isComposing: true })
    expect(ask).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(idea, { key: 'Enter', metaKey: true })
    await advance()
    expect(ask).toHaveBeenCalledTimes(2)
    expect(ask.mock.calls[1][0]).toMatchObject({
      mode: 'discuss', sessionId: expect.any(String), message: expect.stringMatching(/两到三个.*\n光线暖一点/),
      region: { box: expect.any(Array) },
    })
    const proposals = within(screen.getByRole('group', { name: '第 2 轮方案' }))
    fireEvent.click(proposals.getByRole('button', { name: /细化轮廓/ }))
    click('核对选中方案')
    expect(button('聚焦重绘')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('checkbox', { name: '自然融合' })).not.toBeChecked()
    const prompt = screen.getByRole('textbox', { name: '正向词' })
    expect(prompt).toHaveValue('evening sky, fine details')
    fireEvent.change(prompt, { target: { value: 'soft evening light' } })
    await advance(179)
    expect(button(submit)).toBeDisabled()
    await advance(1)
    expect(button(submit)).toBeEnabled()
    expect(enqueue).not.toHaveBeenCalled()
    fireEvent.click(button(submit), { detail: 2 })
    expect(enqueue).not.toHaveBeenCalled()
    click(submit)
    await advance()
    expect(enqueue.mock.calls[0]).toEqual([
      expect.objectContaining({ sourceId: initial.id, tool: 'focus', prompt: 'soft evening light',
        blend: false, strength: 0.7, selection: expect.any(Object) }), null,
    ])
    const confirm = button(/确认消耗/)
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    await advance(2000)
    expect(enqueue).toHaveBeenCalledTimes(2)
    expect(enqueue.mock.calls[1]).toEqual([enqueue.mock.calls[0][0], expect.any(String)])
    expect(props.onQueueChange).toHaveBeenCalledTimes(1)
    expect(props.onGalleryChange).not.toHaveBeenCalled()
    expect(await client.listArchivedImages()).toHaveLength(1)
    const queue = await client.listQueue()
    expect(queue.filter((row) => row.id.startsWith('rt-'))).toHaveLength(1)
    rerender(<StrictMode><RetouchStudio {...props} queue={queue} /></StrictMode>)
    click('查看结果')
    await advance()
    expect(screen.getByRole('slider', { name: '左右拖动比较两版' })).toHaveValue('50')
    fireEvent.click(screen.getByRole('checkbox', { name: '显示选区' }))
    expect(screen.getByRole('img', { name: '聚焦查看范围' })).toBeInTheDocument()
    expect(ask).toHaveBeenCalledTimes(2)
  })

  it('手动选区不启用助手。切换整图时移除遮罩与融合，切回后可撤销', async () => {
    const { props, ipc } = await fixture()
    const estimate = vi.spyOn(ipc, 'estimate')
    const ask = vi.spyOn(ipc, 'ask')
    render(<RetouchStudio {...props} />)
    click('只用手动工具')
    await advance(200)
    expect(button('点击识别')).toBeDisabled()
    expect(button(submit)).toBeDisabled()
    expect(estimate).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('group', { name: '选区画布' }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('checkbox', { name: '自然融合' }))
    await advance(180)
    expect(estimate).toHaveBeenLastCalledWith(expect.objectContaining({ selection: expect.any(Object), blend: true }))
    click('全部工具')
    const box = within(screen.getByRole('region', { name: '微调工具箱' }))
    expect(box.getAllByRole('button')).toHaveLength(11)
    click('表情调整')
    expect(screen.getByText(/选区和保护笔不生效/)).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: '情绪' }), { target: { value: 'sad' } })
    await advance(180)
    expect(estimate).toHaveBeenLastCalledWith(expect.objectContaining({
      tool: 'emotion', emotion: 'sad', selection: null, blend: false, prompt: '', seed: null,
    }))
    click('微调历史')
    await advance()
    click('微调工具')
    click('只改局部')
    expect(screen.getByRole('checkbox', { name: '自然融合' })).toBeChecked()
    click('撤销选区操作')
    expect(button(submit)).toBeDisabled()
    expect(ask).not.toHaveBeenCalled()
  })

  it('浏览独立历史不主动看图，换起点后只分析一次，原图丢失仍能多选移入和移回', async () => {
    const { props, ipc, client, variants } = await fixture()
    const rows = await variants()
    const ask = vi.spyOn(ipc, 'ask')
    const cancel = vi.spyOn(ipc, 'cancel')
    const first = render(<StrictMode><RetouchStudio {...props} /></StrictMode>)
    click('同意并分析这张图')
    await advance()
    first.unmount()
    expect(cancel).toHaveBeenCalledTimes(1)
    await client.deleteArchivedImage(props.initial.id, true)
    render(<StrictMode><RetouchStudio {...props} initial={null} /></StrictMode>)
    await advance()
    expect(screen.getByText(/原图已移走/)).toBeInTheDocument()
    expect(ask).toHaveBeenCalledTimes(1)
    const boxes = screen.getAllByRole('checkbox', { name: /^勾选/ })
    expect(boxes).toHaveLength(3)
    fireEvent.click(boxes[0])
    fireEvent.click(boxes[2])
    click('加入主图库')
    await advance()
    expect((await client.listArchivedImages()).map(({ id }) => id)).toEqual([rows[0].image.id, rows[2].image.id])
    click('移回微调历史')
    await advance()
    expect((await client.listArchivedImages()).map(({ id }) => id)).toEqual([rows[2].image.id])
    expect(await ipc.history()).toHaveLength(3)
    expect(props.onGalleryChange).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getAllByRole('button', { name: /^对比/ })[1])
    await advance()
    expect(ask).toHaveBeenCalledTimes(1)
    click('从此版继续')
    await advance()
    expect(ask).toHaveBeenCalledTimes(2)
    expect(ask.mock.calls[1][0]).toMatchObject({ mode: 'analyze', sourceId: rows[1].image.id, sessionId: null })
    click('关闭助手')
    expect(cancel).toHaveBeenCalledTimes(2)
    click('微调历史')
    await advance()
    click('从此版继续')
    await advance()
    expect(ask).toHaveBeenCalledTimes(2)
  })

  it('按工具套用方案参数，允许继续编辑，并保留已设的手动选区和种子', async () => {
    const { initial } = await fixture()
    const { result } = renderHook(() => useRetouchDraft(initial))
    const plan: AssistantPlan = { title: '试一下', description: '表情', recommended: true, tool: 'emotion',
      strength: 1, prompt: 'wide eyes', negativePrompt: 'blur', region: null, emotion: 'surprised', defry: 4,
      count: 2, sketch: true }
    act(() => result.current.update({ seed: '52', selection: mask, blend: true }))
    act(() => result.current.apply(plan))
    expect(result.current.draft).toMatchObject({ emotion: 'surprised', defry: 4, prompt: 'wide eyes',
      negativePrompt: '', seed: null, selection: null, blend: false, sketch: false, count: 1 })
    act(() => result.current.update({ emotion: 'happy' }))
    expect(result.current.draft.emotion).toBe('happy')
    act(() => result.current.apply({ ...plan, tool: 'lineArt' }))
    expect(result.current.draft).toMatchObject({ sketch: true, prompt: '', defry: 0, emotion: '' })
    act(() => result.current.apply({ ...plan, tool: 'colorize', defry: 2, prompt: 'blue eyes' }))
    expect(result.current.draft).toMatchObject({ sketch: false, prompt: 'blue eyes', defry: 2 })
    act(() => result.current.apply({ ...plan, tool: 'variation' }))
    expect(result.current.draft).toMatchObject({ count: 2, seed: 52, strength: 0.99 })
    act(() => result.current.update({ tool: 'focus', seed: '10000000000' }))
    expect(result.current.draft).toMatchObject({ count: 1, selection: mask, blend: true })
    expect(result.current.issue).toMatch(/种子/)
    act(() => result.current.update({ seed: '0' }))
    expect(result.current.issue).toBe('')
  })

  it('翻页时不拆分同组版本，队列刷新保留已加载的页、对照和勾选项', async () => {
    const { ipc, initial, variants } = await fixture()
    const group = await variants()
    const records = Array.from({ length: 120 }, (_, i) => ({
      ...group[i % 3], image: { ...group[i % 3].image, id: 'row-' + i },
      groupId: i < 29 ? 'single-' + i : 'group-' + Math.floor((i - 29) / 3),
    }))
    const history = vi.spyOn(ipc, 'history').mockImplementation(async (_, limit = 50, offset = 0) =>
      records.slice(offset, offset + limit))
    const { result, rerender } = renderHook((revision: string) => useRetouchHistory(ipc, initial, revision),
      { initialProps: 'initial' })
    await advance()
    expect(result.current.rows).toHaveLength(29)
    expect(result.current.more).toBe(true)
    await act(async () => result.current.loadMore())
    expect(result.current.rows).toHaveLength(59)
    act(() => {
      result.current.pick('row-51')
      result.current.setLeftId('row-31')
      result.current.check('row-29')
      result.current.check('row-45')
    })
    await act(async () => result.current.loadMore())
    await act(async () => result.current.loadMore())
    expect(result.current.rows).toHaveLength(119)
    rerender('finished')
    await advance()
    expect(result.current.checked).toEqual(['row-29', 'row-45'])
    expect(result.current.right.image.id).toBe('row-51')
    expect(result.current.leftId).toBe('row-31')
    expect(result.current.rows).toHaveLength(120)
    expect(result.current.more).toBe(false)
    expect(history.mock.calls.every(([, limit]) => (limit ?? 0) <= 100)).toBe(true)
  })

  it('手动工具使用各自的整图参数。费用核对区明确区分线稿和草图', async () => {
    const { props, ipc } = await fixture()
    const estimate = vi.spyOn(ipc, 'estimate')
    render(<RetouchStudio {...props} />)
    click('只用手动工具')
    await advance()
    const pick = async (name: string) => { click('全部工具'); click(name); await advance(180) }
    await pick('线稿与草图')
    expect(screen.getByText(/线稿 · 整图/)).toBeInTheDocument()
    expect(estimate).toHaveBeenLastCalledWith(expect.objectContaining({ tool: 'lineArt', sketch: false }))
    click('草图')
    await advance(180)
    expect(screen.getByText(/草图 · 整图/)).toBeInTheDocument()
    expect(estimate).toHaveBeenLastCalledWith(expect.objectContaining({ tool: 'lineArt', sketch: true }))
    await pick('自动上色')
    fireEvent.change(screen.getByRole('textbox', { name: '配色描述' }), { target: { value: 'blue' } })
    await advance(180)
    expect(estimate).toHaveBeenLastCalledWith(expect.objectContaining({ tool: 'colorize', prompt: 'blue', sketch: false }))
    await pick('相似变体')
    fireEvent.change(screen.getByRole('combobox', { name: '同组张数' }), { target: { value: '4' } })
    await advance(180)
    expect(estimate).toHaveBeenLastCalledWith(expect.objectContaining({ tool: 'variation', count: 4, strength: 0.8 }))
    for (const [name, tool] of [['画面增强', 'enhance'], ['高清放大', 'upscale'], ['背景移除', 'background'], ['杂物清理', 'cleanup']]) {
      await pick(name)
      expect(estimate).toHaveBeenLastCalledWith(expect.objectContaining({ tool, count: 1, selection: null, blend: false }))
    }
  })
})

describe('助手并发控制', () => {
  it('点选和追问只传当前会话中的选案位置，不回传助手文本和未发送的草稿', async () => {
    const { ipc, initial } = await fixture()
    const ask = vi.spyOn(ipc, 'ask')
    const { result } = renderHook(() => useRetouchAssistant(ipc, initial.id, mask))
    await act(async () => result.current.analyze())
    const plan = result.current.turns[0].reply.plans[1]
    act(() => {
      result.current.selectPlan(plan, plan.region)
      result.current.setIdea('未发送的内容')
    })
    await act(async () => result.current.locate([{ x: 0.8, y: 0.6, exclude: false }]))
    const located = result.current.suggestion
    expect(located).not.toBeNull()
    expect(ask.mock.calls[1][0].message).toMatch(/第 1 轮.*第 2 个方案/)
    expect(ask.mock.calls[1][0].message).not.toContain('未发送的内容')
    expect(ask.mock.calls[1][0].message).not.toContain(plan.title)
    act(() => result.current.selectPlan(plan, plan.region))
    expect(result.current.suggestion).toBe(located)
    act(() => result.current.setIdea('保留天空'))
    await act(async () => result.current.discuss())
    expect(ask.mock.calls[2][0].message).toMatch(/第 1 轮.*第 2 个方案。\n保留天空/)
    expect(result.current.suggestion).toBe(located)
  })

  it('保留手动修改，合并请求中新增的点位，清除后迟到回复不会改变手动选区', async () => {
    const { ipc, initial } = await fixture()
    const first = deferred<AssistantReply>()
    const locate = deferred<AssistantReply>()
    const latest = deferred<AssistantReply>()
    const ask = vi.spyOn(ipc, 'ask').mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(locate.promise).mockReturnValueOnce(latest.promise)
    const { result } = renderHook(() => useRetouchAssistant(ipc, initial.id, mask))
    act(() => result.current.analyze())
    act(() => result.current.onShapeEdit())
    await act(async () => first.resolve(reply(ask.mock.calls[0][0])))
    expect(result.current.ready).toBe(true)
    expect(result.current.suggestion).toBeNull()
    expect(result.current.notice).toContain('手动选区')
    const point = { x: 0.3, y: 0.3, exclude: false }
    const points = [point, { ...point, x: 0.4 }, { ...point, x: 0.6, exclude: true }]
    act(() => {
      result.current.locate([point])
      result.current.locate(points.slice(0, 2))
      result.current.locate(points)
    })
    expect(ask).toHaveBeenCalledTimes(2)
    await act(async () => locate.resolve(reply(ask.mock.calls[1][0])))
    expect(ask).toHaveBeenCalledTimes(3)
    expect(ask.mock.calls[2][0]).toMatchObject({ mode: 'locate', sessionId: 'mock', points })
    expect(result.current.suggestion).toBeNull()
    act(() => result.current.locate([]))
    await act(async () => latest.resolve(reply(ask.mock.calls[2][0])))
    expect(result.current.suggestion).toBeNull()
    expect(result.current.ready).toBe(true)
    expect(result.current.busy).toBeNull()
  })

  it('拒绝会话错配，保留讨论草稿。停止首轮请求后忽略迟到结果，不自动重试', async () => {
    const { ipc, initial } = await fixture()
    const pending = deferred<AssistantReply>()
    const ask = vi.spyOn(ipc, 'ask').mockImplementationOnce(async (request) => reply(request))
      .mockImplementationOnce(async (request) => ({ ...reply(request), sessionId: 'wrong' }))
      .mockReturnValueOnce(pending.promise)
    const cancel = vi.spyOn(ipc, 'cancel')
    const { result } = renderHook(() => useRetouchAssistant(ipc, initial.id, null))
    await act(async () => result.current.analyze())
    act(() => result.current.setIdea('保留衣服'))
    await act(async () => result.current.discuss())
    expect(result.current.ready).toBe(false)
    expect(result.current.idea).toBe('保留衣服')
    expect(result.current.error).toContain('不一致')
    expect(cancel).toHaveBeenCalledWith('mock', ask.mock.calls[1][0].requestId)
    act(() => result.current.analyze())
    act(() => result.current.cancel())
    expect(cancel).toHaveBeenCalledWith(null, ask.mock.calls[2][0].requestId)
    await act(async () => pending.resolve(reply(ask.mock.calls[2][0])))
    await advance(60000)
    expect(result.current.ready).toBe(false)
    expect(result.current.turns).toHaveLength(1)
    expect(ask).toHaveBeenCalledTimes(3)
  })
})

describe('微调费用保护', () => {
  it('不接受过期报价和被动估价令牌。确认内容改变时重新收费确认，可能扣费后锁住同一草稿', async () => {
    const { ipc, draft } = await fixture()
    const pending = deferred<CostEstimate>()
    const price = { lineItems: [], totalAnlas: 20, allowPaidSpendToken: 'estimate' }
    vi.spyOn(ipc, 'estimate').mockReturnValueOnce(pending.promise).mockResolvedValue(price)
    const challenge = (token: string) => ({ code: 'GuardrailConfirmationRequired',
      data: { ...price, allowPaidSpendToken: token } })
    const enqueue = vi.spyOn(ipc, 'enqueue').mockRejectedValueOnce(challenge('first'))
      .mockRejectedValueOnce(challenge('second')).mockRejectedValueOnce({ code: 'MaybeProcessed' })
    const onAccepted = vi.fn()
    const { result, rerender } = renderHook((edit) =>
      useRetouchSubmission({ ipc, draft: edit, guardrail: true, ready: true, account: null, onAccepted }),
    { initialProps: draft })
    await advance(180)
    rerender({ ...draft, requestId: crypto.randomUUID(), prompt: 'new sky' })
    await act(async () => pending.resolve({ ...price, totalAnlas: 99 }))
    expect(result.current.disabled).toBe(true)
    await advance(180)
    expect(result.current.estimate).toMatchObject({ totalAnlas: 20, allowPaidSpendToken: null })
    await act(() => result.current.submit('estimate'))
    expect(enqueue).not.toHaveBeenCalled()
    await act(() => result.current.submit())
    await act(() => result.current.submit('first'))
    expect(result.current.confirm?.allowPaidSpendToken).toBe('second')
    await act(() => result.current.submit('first'))
    expect(enqueue).toHaveBeenCalledTimes(2)
    await act(() => result.current.submit('second'))
    expect(result.current.disabled).toBe(true)
    expect(result.current.error).toContain('可能已扣费')
    await act(() => result.current.submit())
    await advance(60000)
    expect(enqueue).toHaveBeenCalledTimes(3)
    expect(onAccepted).not.toHaveBeenCalled()
  })
})
