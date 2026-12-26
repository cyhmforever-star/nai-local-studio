import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Channel } from '@tauri-apps/api/core'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import { createPreviewIpc, createStudioIpc, type StudioIpc } from '../lib/ipc'
import type { AppUpdate, QueueRow, QueueStatus, UpdateProgress } from '../types/domain'

const release = { version: '0.4.1', notes: '新增快捷键\n<img src=x onerror=alert(1)> [链接](https://example.invalid)' }
const download: UpdateProgress = { stage: 'downloading', downloaded: 1234, total: null }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

function desktop() {
  return {
    ...createPreviewIpc(), preview: false,
    checkForUpdate: vi.fn<StudioIpc['checkForUpdate']>().mockResolvedValue(release),
    installUpdate: vi.fn<StudioIpc['installUpdate']>().mockResolvedValue(undefined),
  }
}

function rows(...statuses: QueueStatus[]): QueueRow[] {
  return statuses.map((status, i) => ({
    id: String(i), model: 'nai-diffusion-5-full', prompt: '', status,
    estimatedAnlas: 0, error: null, sweepId: null, archivedImageIds: [], createdAt: 0,
  }))
}

function observeQueue(client: StudioIpc) {
  const listen = client.listen
  let publish!: (items: QueueRow[]) => void
  vi.spyOn(client, 'listen').mockImplementation(async (event, handler) => {
    if (event === 'QueueUpdated') publish = handler as typeof publish
    return listen(event, handler)
  })
  const mutations = (['pauseQueue', 'cancelQueueItem', 'resumeQueue', 'retryQueueItem', 'enqueueGeneration',
    'enqueueXySweep', 'removeQueueItem', 'clearFinishedQueue'] as const).map((key) => vi.spyOn(client, key))
  return { publish: (items: QueueRow[]) => act(() => publish(items)), mutations }
}

async function settings(client: StudioIpc) {
  const user = userEvent.setup()
  render(<App client={client} />)
  const open = await screen.findByRole('button', { name: '令牌与设置' })
  await user.click(open)
  const dialog = screen.getByRole('dialog')
  const modal = within(dialog)
  const button = (name: string) => modal.getByRole('button', { name })
  return { user, open, dialog, modal, button }
}

afterEach(() => clearMocks())

describe('manual application updates', () => {
  it('uses the two native commands, passing only the checked version and a progress channel', async () => {
    const calls = vi.fn((cmd: string, args: unknown) => {
      if (cmd === 'check_for_update') return release
      if (cmd === 'install_update') {
        const { onProgress } = args as { onProgress: Channel<UpdateProgress> }
        onProgress.onmessage(download)
        return
      }
      throw Error('unexpected command')
    })
    mockIPC(calls)
    const ipc = createStudioIpc()
    expect(await ipc.checkForUpdate()).toEqual(release)
    const receive = vi.fn()
    await ipc.installUpdate(release.version, receive)
    expect(calls.mock.calls).toEqual([
      ['check_for_update', {}],
      ['install_update', { version: release.version, onProgress: expect.any(Channel) }],
    ])
    expect(receive).toHaveBeenCalledWith(download)
  })

  it('does not simulate updates or emit progress in a browser preview', async () => {
    const client = createStudioIpc()
    const check = vi.spyOn(client, 'checkForUpdate')
    const { modal, button } = await settings(client)
    expect(modal.getByText(/仅桌面版/)).toBeVisible()
    expect(button('检查更新')).toBeDisabled()
    expect(check).not.toHaveBeenCalled()
    const receive = vi.fn()
    await expect(client.checkForUpdate()).rejects.toBe('unavailable')
    await expect(client.installUpdate('0.4.1', receive)).rejects.toBe('unavailable')
    expect(receive).not.toHaveBeenCalled()
  })

  it('checks only when asked, displays plain text, and removes the offer on recheck', async () => {
    const client = desktop()
    const { user, modal, button } = await settings(client)
    expect(client.checkForUpdate).not.toHaveBeenCalled()
    const check = button('检查更新')
    check.focus()
    await user.keyboard('{Enter}')
    expect(modal.getByText('发现新版本 v0.4.1')).toBeVisible()
    const notes = modal.getByRole('region', { name: '更新说明' })
    expect(notes.textContent).toBe(release.notes)
    expect(notes.children).toHaveLength(0)
    expect(notes).toHaveAttribute('tabindex', '0')
    expect(button('一键更新')).toHaveAccessibleDescription(/自动重启.*未保存/)
    const pending = deferred<AppUpdate | null>()
    client.checkForUpdate.mockReturnValueOnce(pending.promise)
    await user.dblClick(check)
    expect(client.checkForUpdate).toHaveBeenCalledTimes(2)
    expect(button('正在检查…')).toBeDisabled()
    expect(modal.queryByText('一键更新')).toBeNull()
    await act(async () => pending.resolve(null))
    expect(modal.getByText('已是最新版本')).toBeVisible()
    expect(modal.queryByText('一键更新')).toBeNull()
    expect(client.installUpdate).not.toHaveBeenCalled()
  })

  it('discards pending results across close/reopen without launching parallel checks', async () => {
    const client = desktop()
    const pending = deferred<AppUpdate | null>()
    client.checkForUpdate.mockReturnValueOnce(pending.promise)
    const { user, button, open } = await settings(client)
    await user.click(button('检查更新'))
    await user.click(button('完成'))
    await user.click(open)
    expect(screen.getByText(/等待上次检查/)).toBeVisible()
    expect(client.checkForUpdate).toHaveBeenCalledOnce()
    await act(async () => pending.resolve(release))
    expect(screen.queryByText('一键更新')).toBeNull()
    await user.click(screen.getByRole('button', { name: '检查更新' }))
    expect(screen.getByText('一键更新')).toBeVisible()
    await user.click(screen.getByRole('button', { name: '关闭设置' }))
    await user.click(open)
    expect(screen.queryByText('一键更新')).toBeNull()
  })

  it('translates only known errors and recovers via explicit checks', async () => {
    const client = desktop()
    const { user, button, modal } = await settings(client)
    const errors: [unknown, RegExp][] = [
      ['unavailable', /网络/], ['invalid', /未通过验证/], ['busy', /正在进行/],
      ['queueActive', /生成队列/], ['stale', /版本已变化/], ['installFailed', /安装失败/],
      ['constructor', /更新未完成/], [new Error('private detail'), /更新未完成/],
    ]
    for (const [i, [reason, message]] of errors.entries()) {
      client.checkForUpdate.mockRejectedValueOnce(reason)
      await user.click(button(i === 0 ? '检查更新' : '重试检查'))
      expect(modal.getByRole('alert')).toHaveTextContent(message)
      expect(document.body).not.toHaveTextContent('private detail')
      expect(modal.queryByText('一键更新')).toBeNull()
    }
    client.checkForUpdate.mockResolvedValueOnce({ ...release, notes: '  ' })
    await user.click(button('重试检查'))
    expect(modal.queryByRole('alert')).toBeNull()
    expect(modal.getByText(/暂无更新说明/)).toBeVisible()
  })

  it('requires an empty token draft, including silent autofill, and waits for settings writes', async () => {
    const client = desktop()
    const save = vi.spyOn(client, 'saveApiToken')
    const pending = deferred<string | null>()
    vi.spyOn(client, 'chooseArchiveDirectory').mockReturnValueOnce(pending.promise)
    const { user, button, modal } = await settings(client)
    const input = modal.getByLabelText('NovelAI API 令牌') as HTMLInputElement
    await user.type(input, 'fixture')
    await user.click(button('检查更新'))
    expect(button('一键更新')).toBeDisabled()
    expect(modal.getByText(/令牌尚未保存/)).toBeVisible()
    expect(input.value).toBe('fixture')
    await user.clear(input)
    expect(button('一键更新')).toBeEnabled()
    input.value = 'autofilled'
    await user.click(button('一键更新'))
    expect(button('一键更新')).toBeDisabled()
    expect(save).not.toHaveBeenCalled()
    expect(client.installUpdate).not.toHaveBeenCalled()
    await user.clear(input)
    await user.click(button('选择目录'))
    expect(button('一键更新')).toBeDisabled()
    await act(async () => pending.resolve(null))
    expect(button('一键更新')).toBeEnabled()
  })

  it('keeps a failed first read blocked across dismissal and failed retries until a confirmed empty snapshot', async () => {
    const client = desktop()
    const { mutations } = observeQueue(client)
    const retry = deferred<QueueRow[]>()
    const list = vi.spyOn(client, 'listQueue').mockRejectedValueOnce(new Error('private detail'))
      .mockReturnValueOnce(retry.promise).mockResolvedValueOnce([])
    const { user, open, button } = await settings(client)
    await user.click(button('检查更新'))
    expect(button('一键更新')).toBeDisabled()
    expect(button('一键更新')).toHaveAccessibleDescription(/生成队列读取失败/)
    expect(document.body).not.toHaveTextContent('private detail')
    await user.click(button('一键更新'))
    await user.click(button('完成'))
    await user.click(screen.getByRole('tab', { name: /生成队列/ }))
    expect(screen.queryByText(/队列空闲/)).toBeNull()
    expect(screen.getByRole('button', { name: '重试读取队列' })).toBeEnabled()
    await user.click(open)
    const reopened = within(screen.getByRole('dialog'))
    await user.click(reopened.getByRole('button', { name: '检查更新' }))
    const install = reopened.getByRole('button', { name: '一键更新' })
    expect(install).toBeDisabled()
    expect(list).toHaveBeenCalledOnce()
    await user.dblClick(reopened.getByRole('button', { name: '重试读取队列' }))
    expect(list).toHaveBeenCalledTimes(2)
    expect(install).toBeDisabled()
    expect(install).toHaveAccessibleDescription(/正在读取生成队列/)
    await user.click(install)
    await act(async () => retry.reject('private detail'))
    expect(install).toBeDisabled()
    expect(reopened.getByRole('alert')).toHaveTextContent(/生成队列读取失败/)
    await user.click(reopened.getByRole('button', { name: '重试读取队列' }))
    expect(list).toHaveBeenCalledTimes(3)
    expect(install).toBeEnabled()
    expect(reopened.queryByRole('alert')).toBeNull()
    expect(screen.getByText(/队列空闲/)).toBeVisible()
    expect(client.checkForUpdate).toHaveBeenCalledTimes(2)
    expect(client.installUpdate).not.toHaveBeenCalled()
    mutations.forEach((command) => expect(command).not.toHaveBeenCalled())
  })

  it.each([
    { items: rows('Running', 'Pending', 'Paused', 'MaybeProcessed'), busy: true },
    { items: rows('Paused', 'MaybeProcessed'), busy: false },
  ])('restores warnings from a successful reread (busy: $busy)', async ({ items, busy }) => {
    const client = desktop()
    vi.spyOn(client, 'listQueue').mockRejectedValueOnce('unavailable').mockResolvedValueOnce(items)
    const { user, button } = await settings(client)
    await user.click(button('检查更新'))
    await user.click(button('重试读取队列'))
    const install = button('一键更新')
    expect(install).toHaveAccessibleDescription(/已暂停的任务.*可能已计费/)
    if (busy) {
      expect(install).toBeDisabled()
      expect(install).toHaveAccessibleDescription(/运行中或等待中/)
    } else {
      expect(install).toBeEnabled()
    }
    expect(client.installUpdate).not.toHaveBeenCalled()
  })

  it.each(['resolve', 'reject'])('ignores a late queue retry (%s) after a newer worker event', async (result) => {
    const client = desktop()
    const { publish } = observeQueue(client)
    const retry = deferred<QueueRow[]>()
    vi.spyOn(client, 'listQueue').mockRejectedValueOnce('unavailable').mockReturnValueOnce(retry.promise)
    const { user, button, modal } = await settings(client)
    await user.click(button('检查更新'))
    await user.click(button('重试读取队列'))
    publish(rows('Running', 'MaybeProcessed'))
    await act(async () => result === 'resolve' ? retry.resolve([]) : retry.reject('unavailable'))
    expect(button('一键更新')).toBeDisabled()
    expect(button('一键更新')).toHaveAccessibleDescription(/运行中或等待中.*可能已计费/)
    expect(modal.queryByRole('alert')).toBeNull()
    publish([])
    expect(button('一键更新')).toBeEnabled()
    expect(client.installUpdate).not.toHaveBeenCalled()
  })

  it('does not treat a partial enqueue as a snapshot or let an old empty read clear a newer failure', async () => {
    const client = desktop()
    const initial = deferred<QueueRow[]>()
    const list = vi.spyOn(client, 'listQueue').mockReturnValueOnce(initial.promise).mockRejectedValueOnce('unavailable')
    vi.spyOn(client, 'enqueueGeneration').mockResolvedValueOnce(rows('Paused'))
    const user = userEvent.setup()
    render(<App client={client} />)
    const submit = await screen.findByRole('button', { name: '生成 / 加入队列' })
    await waitFor(() => expect(submit).toBeEnabled())
    await user.click(submit)
    expect(screen.getByTitle('查看生成队列任务')).toHaveTextContent('队列 —')
    expect(screen.getByRole('tab', { name: /生成队列/ })).toHaveTextContent('读取失败')
    await user.click(screen.getByRole('button', { name: '令牌与设置' }))
    await user.click(screen.getByRole('button', { name: '检查更新' }))
    const install = screen.getByRole('button', { name: '一键更新' })
    expect(install).toBeDisabled()
    await user.click(screen.getByRole('button', { name: '重试读取队列' }))
    expect(list).toHaveBeenCalledTimes(2)
    await act(async () => initial.resolve([]))
    expect(install).toBeDisabled()
    expect(install).toHaveAccessibleDescription(/生成队列读取失败.*已暂停的任务/)
    expect(client.installUpdate).not.toHaveBeenCalled()
  })

  it('can refresh a stale Pending enqueue after QueueUpdated subscription fails, without polling or rechecking', async () => {
    const client = desktop()
    const listen = client.listen
    vi.spyOn(client, 'listen').mockImplementation(async (event, handler) => {
      if (event === 'QueueUpdated') throw new Error('subscription failed')
      return listen(event, handler)
    })
    const enqueue = vi.spyOn(client, 'enqueueGeneration').mockResolvedValueOnce(rows('Pending'))
    const refresh = deferred<QueueRow[]>()
    const list = vi.spyOn(client, 'listQueue').mockResolvedValueOnce([]).mockReturnValueOnce(refresh.promise)
    const user = userEvent.setup()
    render(<App client={client} />)
    const submit = await screen.findByRole('button', { name: '生成 / 加入队列' })
    await waitFor(() => expect(submit).toBeEnabled())
    await user.click(submit)
    await user.click(screen.getByRole('button', { name: '令牌与设置' }))
    const modal = within(screen.getByRole('dialog'))
    await user.click(modal.getByRole('button', { name: '检查更新' }))
    const install = modal.getByRole('button', { name: '一键更新' })
    expect(install).toBeDisabled()
    expect(list).toHaveBeenCalledOnce()
    await user.dblClick(modal.getByRole('button', { name: '刷新队列' }))
    expect(list).toHaveBeenCalledTimes(2)
    expect(install).toBeDisabled()
    expect(install).toHaveAccessibleDescription(/正在读取生成队列/)
    expect(screen.getByTitle('查看生成队列任务')).toHaveTextContent('队列 —')
    await act(async () => refresh.resolve(rows('Completed')))
    expect(install).toBeEnabled()
    expect(modal.queryByText('刷新队列')).toBeNull()
    expect(screen.queryByTitle('查看生成队列任务')).toBeNull()
    expect(client.checkForUpdate).toHaveBeenCalledOnce()
    expect(enqueue).toHaveBeenCalledOnce()
    expect(client.installUpdate).not.toHaveBeenCalled()
  })

  it('retains newer worker counts and warnings over a late refresh and falls back to retry on failure', async () => {
    const client = desktop()
    const { publish, mutations } = observeQueue(client)
    const refresh = deferred<QueueRow[]>()
    vi.spyOn(client, 'listQueue').mockResolvedValueOnce(rows('Running'))
      .mockReturnValueOnce(refresh.promise).mockRejectedValueOnce('unavailable').mockResolvedValueOnce([])
    const { user, modal, button } = await settings(client)
    await user.click(button('检查更新'))
    await user.click(button('刷新队列'))
    publish(rows('Pending', 'Running', 'Paused', 'MaybeProcessed', 'Completed'))
    await act(async () => refresh.resolve([]))
    expect(button('一键更新')).toBeDisabled()
    expect(button('一键更新')).toHaveAccessibleDescription(/运行中或等待中.*已暂停的任务.*可能已计费/)
    expect(screen.getByTitle('查看生成队列任务')).toHaveTextContent('队列 4')
    expect(screen.getByRole('tab', { name: /生成队列/ })).toHaveTextContent('生成队列 (4/5)')
    await user.click(button('刷新队列'))
    expect(button('一键更新')).toBeDisabled()
    expect(modal.queryByText('刷新队列')).toBeNull()
    expect(screen.getByTitle('查看生成队列任务')).toHaveTextContent('队列 —')
    await user.click(button('重试读取队列'))
    expect(button('一键更新')).toBeEnabled()
    expect(client.installUpdate).not.toHaveBeenCalled()
    mutations.forEach((command) => expect(command).not.toHaveBeenCalled())
  })

  it('follows live queue changes without ever mutating, retrying or resuming jobs', async () => {
    const client = desktop()
    const { publish, mutations } = observeQueue(client)
    const snapshot = deferred<QueueRow[]>()
    vi.spyOn(client, 'listQueue').mockReturnValueOnce(snapshot.promise)
    const { user, modal, button } = await settings(client)
    await user.click(button('检查更新'))
    expect(modal.getByText(/正在读取生成队列/)).toBeVisible()
    expect(button('一键更新')).toBeDisabled()
    publish(rows('Pending'))
    await act(async () => snapshot.resolve([]))
    expect(button('一键更新')).toBeDisabled()
    expect(modal.getByText(/生成队列有运行中/)).toBeVisible()
    publish(rows('Completed'))
    expect(button('一键更新')).toBeEnabled()
    publish(rows('Running', 'Paused'))
    expect(button('一键更新')).toBeDisabled()
    publish(rows('Paused', 'MaybeProcessed'))
    expect(modal.getByText(/已暂停的任务/)).toBeVisible()
    expect(modal.getByText(/可能已计费/)).toBeVisible()
    expect(button('一键更新')).toBeEnabled()
    client.installUpdate.mockRejectedValueOnce('queueActive')
    await user.click(button('一键更新'))
    expect(modal.getByRole('alert')).toHaveTextContent(/生成队列/)
    expect(client.installUpdate).toHaveBeenCalledOnce()
    mutations.forEach((command) => expect(command).not.toHaveBeenCalled())
  })

  it('locks settings through download/install/restart and displays cumulative channel values', async () => {
    const client = desktop()
    const pending = deferred<void>()
    client.installUpdate.mockReturnValueOnce(pending.promise)
    const { user, dialog, modal, button } = await settings(client)
    await user.click(button('检查更新'))
    await user.dblClick(button('一键更新'))
    expect(client.installUpdate).toHaveBeenCalledExactlyOnceWith(release.version, expect.any(Function))
    const [, progress] = client.installUpdate.mock.calls[0]
    expect(fireEvent.keyDown(dialog, { key: 'Escape' })).toBe(false)
    const cancel = new Event('cancel', { cancelable: true })
    fireEvent(dialog, cancel)
    expect(cancel.defaultPrevented).toBe(true)
    await user.click(dialog)
    expect(dialog).toHaveAttribute('open')
    for (const name of ['关闭设置', '完成', '保存令牌', '选择目录']) expect(button(name)).toBeDisabled()
    expect(modal.getByLabelText('NovelAI API 令牌')).toBeDisabled()
    expect(modal.queryByText('检查更新')).toBeNull()
    act(() => progress(download))
    expect(modal.getByText(/1,234 字节 · 总大小未知/)).toBeVisible()
    expect(modal.getByRole('progressbar')).not.toHaveAttribute('value')
    act(() => progress({ ...download, downloaded: 2000, total: 8000 }))
    expect(modal.getByText(/2,000 字节 · 25%/)).toBeVisible()
    expect(modal.getByRole('progressbar')).toHaveAttribute('value', '25')
    act(() => progress({ ...download, stage: 'installing' }))
    expect(modal.getByText(/正在安装更新/)).toBeVisible()
    expect(modal.queryByRole('progressbar')).toBeNull()
    act(() => progress({ ...download, stage: 'restarting' }))
    expect(modal.getByText(/正在重启应用/)).toBeVisible()
    await act(async () => pending.resolve())
    act(() => progress(download))
    expect(modal.getByText(/正在重启应用/)).toBeVisible()
    expect(button('关闭设置')).toBeDisabled()
  })

  it('requires a fresh offer after failure and ignores late progress from a previous install', async () => {
    const client = desktop()
    const retry = deferred<void>()
    client.installUpdate.mockRejectedValueOnce('stale').mockReturnValueOnce(retry.promise)
    const { user, button, modal } = await settings(client)
    await user.click(button('检查更新'))
    await user.click(button('一键更新'))
    expect(modal.getByRole('alert')).toHaveTextContent(/版本已变化/)
    expect(modal.queryByText('一键更新')).toBeNull()
    expect(button('关闭设置')).toBeEnabled()
    client.checkForUpdate.mockResolvedValueOnce({ ...release, version: '0.4.2' })
    await user.click(button('重试检查'))
    await user.click(button('一键更新'))
    expect(client.installUpdate).toHaveBeenLastCalledWith('0.4.2', expect.any(Function))
    act(() => client.installUpdate.mock.calls[0][1]({ ...download, stage: 'restarting' }))
    expect(modal.getByText(/正在下载更新/)).toBeVisible()
    await act(async () => retry.reject('private detail'))
    expect(modal.getByRole('alert')).toHaveTextContent(/更新未完成/)
    expect(document.body).not.toHaveTextContent('private detail')
    expect(button('完成')).toBeEnabled()
    expect(button('重试检查')).toBeEnabled()
  })
})
