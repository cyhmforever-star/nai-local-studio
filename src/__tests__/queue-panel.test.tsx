import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import App from '../App'
import { QueuePanel, type QueueView } from '../components/QueuePanel'
import { createPreviewIpc } from '../lib/ipc'
import type { QueueRow, QueueStatus } from '../types/domain'

function row(id: string, status: QueueStatus, estimatedAnlas = 0, localRetryOnly = false): QueueRow {
  return {
    id, status, estimatedAnlas, localRetryOnly, model: 'nai-diffusion-5-full', prompt: `prompt-${id}`,
    archivedImageIds: [], error: null, sweepId: null, createdAt: 1,
  }
}

function panel(rows: QueueRow[], status: QueueView['status'] = 'ready') {
  const queue: QueueView = { rows, status, activeCount: null, read: vi.fn() }
  return {
    queue,
    onPauseQueue: vi.fn(),
    onResumeQueue: vi.fn(),
    onCancelItem: vi.fn(),
    onRetryItem: vi.fn(),
    onRemoveItem: vi.fn(),
    onClearFinished: vi.fn(),
    onRefreshAccount: vi.fn(),
  }
}

const button = (name: string) => screen.getByRole('button', { name })

describe('生成队列', () => {
  it('keeps mutations locked through App until IPC settles and preserves a newer live status', async () => {
    const client = createPreviewIpc()
    const listen = client.listen.bind(client)
    let publish!: (rows: QueueRow[]) => void
    vi.spyOn(client, 'listen').mockImplementation(async (event, handler) => {
      if (event === 'QueueUpdated') publish = handler as typeof publish
      return listen(event, handler)
    })
    let finish!: (rows: QueueRow[]) => void
    const pending = new Promise<QueueRow[]>((resolve) => { finish = resolve })
    const pause = vi.spyOn(client, 'pauseQueue').mockReturnValue(pending)
    vi.spyOn(client, 'listQueue').mockResolvedValue([row('new', 'Pending')])
    const user = userEvent.setup()
    render(<App client={client} />)
    await user.click(await screen.findByRole('tab', { name: /生成队列/ }))
    await user.dblClick(await screen.findByRole('button', { name: '暂停队列' }))
    expect(pause).toHaveBeenCalledOnce()
    act(() => publish([row('new', 'Paused')]))
    expect(button('继续队列')).toBeDisabled()
    await act(async () => finish([row('new', 'Pending')]))
    expect(button('继续队列')).toBeEnabled()
    expect(screen.getByText('已暂停')).toBeVisible()
  })

  it('resets a hidden history filter when a cleared queue receives new work', async () => {
    const props = panel([row('old', 'Completed')])
    const user = userEvent.setup()
    const view = render(<QueuePanel {...props} />)
    await user.selectOptions(screen.getByLabelText('筛选队列任务'), 'history')
    view.rerender(<QueuePanel {...props} queue={{ ...props.queue, rows: [] }} />)
    expect(screen.getByText('队列空闲')).toBeVisible()
    view.rerender(<QueuePanel {...props} queue={{ ...props.queue, rows: [row('new', 'Pending')] }} />)
    expect(screen.getByText('prompt-new')).toBeVisible()
  })

  it('reports current estimates without treating history, uncertain bills or local retries as new costs', async () => {
    const props = panel([
      row('old', 'Completed', 55), row('live', 'Running', 12), row('next', 'Pending', 0),
      row('paused', 'Paused', 8), row('cancelled', 'Cancelled', 10), row('failed', 'Failed', 22),
      row('unknown', 'MaybeProcessed', 17), row('local', 'MaybeProcessed', 4, true),
    ])
    const user = userEvent.setup()
    render(<div role="tabpanel"><QueuePanel {...props} /></div>)
    expect(screen.queryByRole('button', { name: /XY/ })).toBeNull()
    const summary = screen.getByRole('region', { name: '运行与待执行预估' })
    expect(summary).toHaveTextContent('20 Anlas')
    expect(summary).toHaveTextContent('运行 1 · 排队 1 · 暂停 1')
    expect(screen.getByText('预估 0 Anlas')).toBeVisible()
    expect(screen.getByText('重试不扣费')).toBeVisible()
    expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('prompt-live')
    const filter = screen.getByRole('combobox', { name: '筛选队列任务' })
    const tab = screen.getByRole('tabpanel')
    tab.scrollTop = 800
    await user.selectOptions(filter, 'attention')
    expect(tab.scrollTop).toBe(0)
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getByText('prompt-local')).toBeVisible()
    expect(screen.getByText('prompt-failed')).toBeVisible()
    await user.selectOptions(filter, 'active')
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.queryByText('prompt-old')).toBeNull()
    expect(screen.getByText('请求可能已扣费，已禁止自动重试')).toBeVisible()
    await user.selectOptions(filter, 'history')
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.getByText('prompt-cancelled')).toBeVisible()
    expect(props.onRetryItem).not.toHaveBeenCalled()
  })

  it('uses a single balance check for uncertain requests, leaves retry explicit and locks in-flight actions', async () => {
    const props = panel([row('first', 'MaybeProcessed', 9), row('second', 'MaybeProcessed', 3)])
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    props.onRetryItem.mockReturnValue(pending)
    const user = userEvent.setup()
    render(<QueuePanel {...props} />)
    await user.click(button('核对账户余额'))
    expect(props.onRefreshAccount).toHaveBeenCalledOnce()
    expect(props.onRetryItem).not.toHaveBeenCalled()
    const [first, second] = screen.getAllByRole('button', { name: '确认手动重试' })
    await user.dblClick(first)
    expect(props.onRetryItem).toHaveBeenCalledExactlyOnceWith('first')
    expect(second).toBeDisabled()
    await act(async () => finish())
    expect(second).toBeEnabled()
  })

  it('does not present a paused zero quote as the current price when the worker detects an increase', () => {
    const props = panel([{ ...row('pause', 'Paused'), error: '预计费用已从 0 增至 17 Anlas，请重新确认后继续。' }])
    render(<QueuePanel {...props} />)
    const summary = screen.getByRole('region', { name: '运行与待执行预估' })
    expect(summary).toHaveTextContent('原预估')
    expect(summary).toHaveTextContent(/继续前重新核价/)
    expect(screen.getByText('原预估 0 Anlas')).not.toHaveClass('queue-free')
    expect(screen.getByText(/增至 17 Anlas/)).toBeVisible()
    expect(props.onResumeQueue).not.toHaveBeenCalled()
  })

  it('keeps partial results in needs-attention and offers a balance check, never a generation retry', async () => {
    const props = panel([{ ...row('partial', 'Completed', 24), archivedImageIds: ['stored'],
      error: '返回图片数量与请求不符，已保留收到的全部图片。请核对余额。' }])
    const user = userEvent.setup()
    render(<QueuePanel {...props} />)
    await user.selectOptions(screen.getByLabelText('筛选队列任务'), 'attention')
    expect(screen.getByText('prompt-partial')).toBeVisible()
    expect(screen.queryByRole('button', { name: /重试/ })).toBeNull()
    await user.click(button('核对账户余额'))
    expect(props.onRefreshAccount).toHaveBeenCalledOnce()
    expect(props.onRetryItem).not.toHaveBeenCalled()
    await user.click(button('清理已完成'))
    expect(screen.getByRole('dialog')).toHaveTextContent(/收图异常/)
  })

  it('does not block urgent pause or cancel during a slow balance check or replay a fast double-click', async () => {
    const props = panel([row('waiting', 'Pending'), row('unknown', 'MaybeProcessed', 8)])
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    props.onRefreshAccount.mockReturnValue(pending)
    const user = userEvent.setup()
    render(<QueuePanel {...props} />)
    await user.dblClick(button('核对账户余额'))
    expect(props.onRefreshAccount).toHaveBeenCalledOnce()
    expect(button('确认手动重试')).toBeDisabled()
    expect(button('取消')).toBeEnabled()
    await user.dblClick(button('暂停队列'))
    expect(props.onPauseQueue).toHaveBeenCalledOnce()
    await act(async () => finish())
    expect(button('确认手动重试')).toBeEnabled()
  })

  it('explains that clearing includes failures and local XY retry records even with a filter active', async () => {
    const props = panel([
      row('old', 'Completed'), { ...row('xy', 'Failed', 17, true), sweepId: 'grid', archivedImageIds: ['png'] },
      row('cancelled', 'Cancelled'), row('staged', 'MaybeProcessed', 4, true),
    ])
    const user = userEvent.setup()
    render(<QueuePanel {...props} />)
    expect(screen.queryByRole('button', { name: /核对账户余额|移除队列项 staged|移除队列项 xy/ })).toBeNull()
    expect(button('仅重试本地拼图')).toBeEnabled()
    await user.selectOptions(screen.getByLabelText('筛选队列任务'), 'history')
    await user.click(button('清理已完成'))
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('已完成 1 · 失败 1 · 已取消 1')
    expect(dialog).toHaveTextContent(/本地拼图/)
    expect(dialog).toHaveTextContent(/不删除已归档的图片/)
    expect(props.onClearFinished).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(props.onClearFinished).not.toHaveBeenCalled()
    await user.click(button('清理已完成'))
    await user.click(button('确认清理'))
    expect(props.onClearFinished).toHaveBeenCalledOnce()
    expect(props.onRemoveItem).not.toHaveBeenCalled()
  })

  it('does not allow a changed set of finished items or a running task to be removed on old consent', async () => {
    const props = panel([row('old', 'Completed'), row('waiting', 'Pending')])
    const user = userEvent.setup()
    const view = render(<QueuePanel {...props} />)
    await user.click(button('清理已完成'))
    view.rerender(<QueuePanel {...props} queue={{ ...props.queue, rows: [row('old', 'Completed'), row('waiting', 'Failed')] }} />)
    expect(button('确认清理')).toBeDisabled()
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }))
    expect(props.onClearFinished).not.toHaveBeenCalled()
    await user.click(button('移除队列项 waiting'))
    view.rerender(<QueuePanel {...props} queue={{ ...props.queue, rows: [row('waiting', 'Running')] }} />)
    expect(button('确认移除')).toBeDisabled()
    expect(props.onRemoveItem).not.toHaveBeenCalled()
  })

  it('keeps repeated prompts distinguishable after filtering and removes only the reviewed ID', async () => {
    const props = panel([
      row('done', 'Completed'),
      { ...row('first', 'Failed'), prompt: 'forest' },
      { ...row('second', 'Failed'), prompt: 'forest' },
    ])
    const user = userEvent.setup()
    render(<QueuePanel {...props} />)
    await user.selectOptions(screen.getByLabelText('筛选队列任务'), 'attention')
    expect(screen.getAllByRole('listitem')[1]).toHaveTextContent('#3')
    await user.click(button('移除队列项 second'))
    expect(screen.getByRole('dialog', { name: '移除任务 #3' })).toHaveTextContent('forest')
    expect(props.onRemoveItem).not.toHaveBeenCalled()
    await user.click(button('确认移除'))
    expect(props.onRemoveItem).toHaveBeenCalledExactlyOnceWith('second')
    expect(props.onClearFinished).not.toHaveBeenCalled()
  })

  it('keeps a partial queue readable on a failed refresh without guessing totals or enabling resubmission', async () => {
    const props = panel([row('paused', 'Paused'), row('failed', 'Failed', 12)], 'failed')
    render(<QueuePanel {...props} />)
    expect(screen.getByRole('alert')).toHaveTextContent('生成队列读取失败')
    expect(screen.queryByText(/队列空闲/)).toBeNull()
    expect(screen.queryByRole('region', { name: '运行与待执行预估' })).toBeNull()
    expect(button('继续队列')).toBeDisabled()
    expect(button('重试')).toBeDisabled()
    expect(button('清理已完成')).toBeDisabled()
    fireEvent.click(button('重试读取队列'))
    expect(props.queue.read).toHaveBeenCalledOnce()
  })

  it('can read a fresh snapshot after missing events and distinguishes cancellation from a refund', async () => {
    const props = panel([row('live', 'Running', 10)])
    const user = userEvent.setup()
    const view = render(<QueuePanel {...props} />)
    await user.click(button('刷新队列'))
    expect(props.queue.read).toHaveBeenCalledOnce()
    expect(screen.getByText(/已发出的请求仍可能扣费/)).toBeVisible()
    await user.click(button('取消'))
    expect(props.onCancelItem).toHaveBeenCalledExactlyOnceWith('live')
    view.rerender(<QueuePanel {...props} queue={{ ...props.queue, rows: [
      { ...row('live', 'Running', 10), error: '已请求取消；已经发出的请求仍会等待结果并归档。' },
    ] }} />)
    expect(button('已请求取消')).toBeDisabled()
    expect(screen.queryByRole('button', { name: /移除队列项/ })).toBeNull()
  })
})
