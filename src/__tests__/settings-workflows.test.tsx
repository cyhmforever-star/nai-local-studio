import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import App from '../App'
import { createPreviewIpc, type StudioIpc } from '../lib/ipc'

async function openSettings(client: StudioIpc) {
  const user = userEvent.setup()
  const app = render(<App client={client} />)
  await user.click(await screen.findByRole('button', { name: '令牌与设置' }))
  const modal = within(screen.getByRole('dialog', { name: '令牌与设置' }))
  const button = (name: string) => modal.getByRole('button', { name })
  return { user, app, modal, button }
}

describe('Studio settings workflows', () => {
  it('keeps the original clear button focused as a safe cancel target for a second activation', async () => {
    const client = createPreviewIpc()
    await client.saveApiToken('pst-in-memory')
    const clear = vi.spyOn(client, 'clearApiToken')
    const { user, button } = await openSettings(client)
    const initial = button('清除令牌')
    await user.click(initial)
    expect(button('取消')).toBe(initial)
    expect(initial).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(button('清除令牌')).toHaveFocus()
    expect(clear).not.toHaveBeenCalled()
  })

  it('keeps a replacement draft on cancel and clears it from the open dialog on confirmed removal', async () => {
    const client = createPreviewIpc()
    await client.saveApiToken('pst-in-memory')
    const save = vi.spyOn(client, 'saveApiToken')
    const clear = vi.spyOn(client, 'clearApiToken')
    const { user, modal, button } = await openSettings(client)
    const token = modal.getByLabelText('NovelAI API 令牌')
    const draft = 'pst-unsaved-draft'
    await user.type(token, draft)
    await user.click(button('清除令牌'))
    await user.click(button('取消'))
    expect(clear).not.toHaveBeenCalled()
    expect(token).toHaveValue(draft)
    await user.click(button('清除令牌'))
    await user.click(button('确认清除'))
    expect(clear).toHaveBeenCalledOnce()
    expect(save).not.toHaveBeenCalled()
    expect(token).toHaveValue('')
    expect(token).toHaveFocus()
    expect(document.body.innerHTML).not.toContain(draft)
    expect(button('保存令牌')).toBeVisible()
  })

  it('normalizes a preview path and does not rewrite the same folder when only whitespace changes', async () => {
    const client = createPreviewIpc()
    const write = vi.spyOn(client, 'updateSettings')
    const { user, modal, button } = await openSettings(client)
    const archive = modal.getByLabelText('PNG 归档目录')
    await user.type(archive, '  /Preview/插画  ')
    await user.click(button('保存目录'))
    expect(archive).toHaveValue('/Preview/插画')
    expect(button('保存目录')).toBeDisabled()
    await user.type(archive, ' ')
    expect(button('保存目录')).toBeDisabled()
    expect(write).toHaveBeenCalledOnce()
  })

  it('submits only the directory on Enter and keeps a failed draft available for retry', async () => {
    const client = createPreviewIpc()
    const save = vi.spyOn(client, 'saveApiToken')
    const write = vi.spyOn(client, 'updateSettings').mockRejectedValueOnce({ code: 'Database' })
    const { user, modal, button } = await openSettings(client)
    const archive = modal.getByLabelText('PNG 归档目录')
    await user.type(modal.getByLabelText('NovelAI API 令牌'), 'pst-draft-only')
    await user.type(archive, '/Preview/Retry{Enter}')
    expect(modal.getByRole('alert')).toHaveTextContent('无法读写本地设置')
    expect(archive).toHaveValue('/Preview/Retry')
    expect(button('保存目录')).toBeEnabled()
    await user.click(button('保存目录'))
    expect(write).toHaveBeenCalledTimes(2)
    expect(button('保存目录')).toBeDisabled()
    expect(save).not.toHaveBeenCalled()
    expect(modal.queryByRole('alert')).toBeNull()
    expect((await client.getBootstrapState()).settings.archiveDir).toBe('/Preview/Retry')
  })

  it('returns to the built-in archive through settings without choosing or deleting files', async () => {
    const client = { ...createPreviewIpc(), preview: false }
    const original = (await client.getBootstrapState()).settings
    await client.updateSettings({ ...original, archiveDir: '/Preview/Custom' })
    const write = vi.spyOn(client, 'updateSettings')
    const choose = vi.spyOn(client, 'chooseArchiveDirectory')
    const remove = vi.spyOn(client, 'deleteArchivedImage')
    const { user, modal, button } = await openSettings(client)
    await user.click(button('使用默认目录'))
    expect(write).toHaveBeenCalledExactlyOnceWith(original)
    expect(modal.getByLabelText('PNG 归档目录')).toHaveValue('')
    expect(modal.queryByRole('button', { name: '使用默认目录' })).toBeNull()
    expect(choose).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('keeps the current recipe while persisting the next startup model and desktop queue preferences', async () => {
    const client = { ...createPreviewIpc(), preview: false }
    const original = {
      ...(await client.getBootstrapState()).settings, archiveDir: '/Preview/Current', requestIntervalMs: 345,
    }
    await client.updateSettings(original)
    const write = vi.spyOn(client, 'updateSettings')
    const estimate = vi.spyOn(client, 'estimateCost')
    const submit = vi.spyOn(client, 'enqueueGeneration')
    const { user, app, modal, button } = await openSettings(client)
    await user.click(modal.getByText('生成偏好'))
    const interval = modal.getByLabelText('队列间隔')
    expect(interval).toHaveValue('345')
    const defaultModel = 'nai-diffusion-5-full-medium'
    await user.selectOptions(modal.getByLabelText('启动模型'), defaultModel)
    expect(write).toHaveBeenLastCalledWith({ ...original, defaultModel })
    await user.selectOptions(interval, '3000')
    await user.click(modal.getByLabelText('实时去噪预览'))
    const saved = { ...original, defaultModel, streamPreviews: false, requestIntervalMs: 3000 }
    expect(write).toHaveBeenCalledTimes(3)
    expect((await client.getBootstrapState()).settings).toEqual(saved)
    await user.click(button('关闭设置'))
    await waitFor(() => expect(estimate).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: original.defaultModel }), 1,
    ))
    app.unmount()
    render(<App client={client} />)
    await waitFor(() => expect(estimate).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: defaultModel, effort: 'medium' }), 1,
    ))
    expect(submit).not.toHaveBeenCalled()
  })

  it('retains committed preferences after an unsuccessful save', async () => {
    const client = { ...createPreviewIpc(), preview: false }
    vi.spyOn(client, 'updateSettings').mockRejectedValueOnce({ code: 'Database' })
    const { user, modal } = await openSettings(client)
    await user.click(modal.getByText('生成偏好'))
    const preview = modal.getByLabelText('实时去噪预览')
    await user.click(preview)
    expect(modal.getByRole('alert')).toHaveTextContent('无法读写本地设置')
    expect(preview).toBeChecked()
    expect((await client.getBootstrapState()).settings.streamPreviews).toBe(true)
  })

  it('locks the new preferences and archive reset while an accepted update restarts', async () => {
    const client = {
      ...createPreviewIpc(), preview: false,
      checkForUpdate: vi.fn<StudioIpc['checkForUpdate']>().mockResolvedValue({ version: '0.5.1', notes: '' }),
      installUpdate: vi.fn<StudioIpc['installUpdate']>().mockResolvedValue(undefined),
    }
    await client.updateSettings({ ...(await client.getBootstrapState()).settings, archiveDir: '/Preview/Other' })
    const write = vi.spyOn(client, 'updateSettings')
    const { user, modal, button } = await openSettings(client)
    await user.click(modal.getByText('生成偏好'))
    await user.click(button('检查更新'))
    await user.click(button('一键更新'))
    expect(modal.getByText(/正在重启应用/)).toBeVisible()
    for (const label of ['启动模型', '实时去噪预览', '队列间隔']) {
      expect(modal.getByLabelText(label)).toBeDisabled()
    }
    expect(button('使用默认目录')).toBeDisabled()
    expect(write).not.toHaveBeenCalled()
    expect(client.installUpdate).toHaveBeenCalledOnce()
  })
})
