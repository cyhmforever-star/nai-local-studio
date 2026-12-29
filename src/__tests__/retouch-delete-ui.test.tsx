import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import { RetouchStudioHistory } from '../components/RetouchStudioHistory'
import { createPreviewIpc } from '../lib/ipc'
import { createDefaultRecipe } from '../lib/recipe'
import type { RetouchDraft } from '../types/retouch'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// Seed the page-local preview through its own queue. No desktop IPC or files.
async function fixture() {
  vi.useFakeTimers()
  const client = createPreviewIpc()
  const recipe = { ...createDefaultRecipe(), prompt: 'evening sky', seed: 21 }
  await client.enqueueGeneration(recipe, 1, (await client.estimateCost(recipe)).allowPaidSpendToken)
  await vi.runAllTimersAsync()
  const [original] = await client.listArchivedImages()
  const draft: RetouchDraft = {
    sourceId: original.id, requestId: crypto.randomUUID(), tool: 'variation', prompt: 'night', negativePrompt: '',
    seed: 0, strength: 0.7, defry: 0, emotion: '', scale: 4, sketch: false, blend: false, count: 3, selection: null,
  }
  const api = client.retouch
  await api.enqueue(draft, (await api.estimate(draft)).allowPaidSpendToken)
  await vi.runAllTimersAsync()
  vi.useRealTimers()
  const rows = await api.history()
  const ids = rows.map(row => row.image.id)
  const props = { client, source: null, revision: 'initial', onGalleryChange: vi.fn(), onEdit: vi.fn() }
  const perform = api.deleteVersions
  const erase = vi.spyOn(api, 'deleteVersions')
  return { client, api, original, props, rows, ids, erase, perform }
}

const panel = () => within(screen.getByLabelText('历史版本'))
const thumbs = () => panel().getAllByRole('button', { name: /^对比 / })
const checks = () => panel().getAllByRole('checkbox', { name: /^勾选 / })
const remove = () => panel().getByRole('button', { name: '删除图像' })
const confirmation = { name: '删除微调图像？' }
const dialog = () => screen.getByRole('dialog', confirmation)
const confirm = () => within(dialog()).getByRole('button', { name: '确认删除' })
const cancel = () => within(dialog()).getByRole('button', { name: '取消' })
async function ready() {
  await waitFor(() => expect(thumbs()).toHaveLength(3))
}

describe('微调历史删除图像', () => {
  it('从图库打开历史，取消不删除，未勾选时仅删除当前对比版本并刷新主图库', async () => {
    const { client, api, original, ids, erase } = await fixture()
    await api.setGallery([ids[1]], true)
    const archiveDelete = vi.spyOn(client, 'deleteArchivedImage')
    const ask = vi.spyOn(api, 'ask')
    const enqueue = vi.spyOn(api, 'enqueue')
    render(<App client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: '图库' }))
    await screen.findByText('2 张 PNG')
    fireEvent.click(screen.getByRole('button', { name: '微调历史' }))
    await ready()
    fireEvent.click(thumbs()[1])
    fireEvent.click(remove())
    expect(dialog()).toHaveTextContent('主图库')
    expect(dialog()).toHaveTextContent('离线预览')
    expect(dialog()).toHaveTextContent('结果 2')
    expect(cancel()).toHaveFocus()
    fireEvent.click(cancel())
    expect(screen.queryByRole('dialog', confirmation)).toBeNull()
    fireEvent.click(remove())
    fireEvent(dialog(), new Event('cancel', { bubbles: true, cancelable: true }))
    expect(screen.queryByRole('dialog', confirmation)).toBeNull()
    expect(screen.getByRole('dialog', { name: '微调工作台' })).toBeVisible()
    expect(erase).not.toHaveBeenCalled()
    expect(thumbs()[1]).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(remove())
    await act(async () => { fireEvent.click(confirm()) })
    expect(erase).toHaveBeenCalledExactlyOnceWith([ids[1]])
    expect(thumbs()).toHaveLength(2)
    expect(thumbs()[1]).toHaveAttribute('aria-pressed', 'true')
    expect((await api.history()).map(row => row.image.id)).toEqual([ids[0], ids[2]])
    fireEvent.click(screen.getByRole('button', { name: '关闭微调工作台' }))
    await screen.findByText('1 张 PNG')
    expect(await client.listArchivedImages()).toEqual([original])
    expect(archiveDelete).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('勾选优先于当前版本，混合删除仅历史和主图库版本后保留对比目标并重置左图', async () => {
    const { api, props, original, ids, erase } = await fixture()
    await api.setGallery([ids[0]], true)
    await props.client.toggleArchivedStar(ids[0], true)
    // Check the permanent-delete warning using the same in-memory transport.
    render(<RetouchStudioHistory {...props} client={{ ...props.client, preview: false }} />)
    await ready()
    fireEvent.click(thumbs()[1])
    const left = screen.getByRole('combobox', { name: '左侧对照' })
    fireEvent.change(left, { target: { value: ids[0] } })
    fireEvent.click(checks()[0])
    fireEvent.click(checks()[2])
    fireEvent.click(remove())
    expect(dialog()).toHaveTextContent('已选 2 张，其中 1 张也会从主图库移除')
    expect(dialog()).toHaveTextContent('已收藏')
    expect(dialog()).toHaveTextContent('保留原图和其他版本')
    expect(dialog()).toHaveTextContent(/本地 PNG.*无法撤销/)
    const targets = within(dialog()).getAllByRole('listitem')
    expect(targets).toHaveLength(2)
    expect(targets[0]).toHaveTextContent('结果 1')
    expect(targets[1]).toHaveTextContent('结果 3')
    await act(async () => { fireEvent.click(confirm()) })
    expect(erase).toHaveBeenCalledExactlyOnceWith([ids[0], ids[2]])
    expect(props.onGalleryChange).toHaveBeenCalledExactlyOnceWith([ids[0], ids[2]])
    expect(thumbs()).toHaveLength(1)
    expect(thumbs()[0]).toHaveAttribute('aria-pressed', 'true')
    expect(checks()[0]).not.toBeChecked()
    expect(left).toHaveValue(original.id)
    expect((await api.history()).map(row => row.image.id)).toEqual([ids[1]])
    fireEvent.click(remove())
    await act(async () => { fireEvent.click(confirm()) })
    expect(screen.getByText('还没有微调结果')).toBeVisible()
    expect(panel().queryByRole('button', { name: '删除图像' })).toBeNull()
    expect(await api.history()).toEqual([])
    expect(await props.client.listArchivedImages()).toEqual([original])
  })

  it('修改起点本身及含该起点的多选均禁止删除，其他版本仍可操作', async () => {
    const { props, rows, erase } = await fixture()
    render(<RetouchStudioHistory {...props} source={rows[1].image} />)
    await ready()
    fireEvent.click(thumbs()[1])
    expect(remove()).toBeDisabled()
    expect(panel().getByText(/包含当前修改起点/)).toHaveTextContent('从图库打开微调历史')
    fireEvent.click(thumbs()[0])
    fireEvent.click(checks()[2])
    fireEvent.click(checks()[1])
    expect(remove()).toBeDisabled()
    fireEvent.click(remove())
    expect(screen.queryByRole('dialog', confirmation)).toBeNull()
    expect(erase).not.toHaveBeenCalled()
    fireEvent.click(checks()[1])
    expect(remove()).toBeEnabled()
  })

  it('删除失败时显示错误，保留勾选和原图，不自动重试', async () => {
    const { props, ids, api, erase } = await fixture()
    erase.mockRejectedValueOnce({ code: 'Io' })
    render(<RetouchStudioHistory {...props} />)
    await ready()
    fireEvent.click(checks()[2])
    fireEvent.click(remove())
    await act(async () => { fireEvent.click(confirm()) })
    expect(panel().getByRole('alert')).toHaveTextContent('本地文件读写失败')
    expect(screen.queryByRole('dialog', confirmation)).toBeNull()
    expect(erase).toHaveBeenCalledExactlyOnceWith([ids[2]])
    expect(props.onGalleryChange).not.toHaveBeenCalled()
    expect(await api.history()).toHaveLength(3)
    expect(checks()[2]).toBeChecked()
    fireEvent.click(remove())
    await act(async () => { fireEvent.click(confirm()) })
    expect(erase.mock.calls).toEqual([[[ids[2]]], [[ids[2]]]])
    expect(thumbs()).toHaveLength(2)
    expect(panel().queryByRole('alert')).toBeNull()
  })

  it('确认前队列刷新导致当前版本变化时关闭确认框，不把旧操作转给新图', async () => {
    const { props, api, rows, erase } = await fixture()
    const view = render(<RetouchStudioHistory {...props} />)
    await ready()
    fireEvent.click(remove())
    expect(confirm()).toBeEnabled()
    vi.spyOn(api, 'history').mockResolvedValueOnce([rows[2], rows[0], rows[1]])
    await act(async () => { view.rerender(<RetouchStudioHistory {...props} revision="new-result" />) })
    expect(screen.queryByRole('dialog', confirmation)).toBeNull()
    expect(thumbs()[2]).toHaveAttribute('aria-pressed', 'true')
    expect(erase).not.toHaveBeenCalled()
    expect(props.onGalleryChange).not.toHaveBeenCalled()
  })

  it('删除已成功但历史刷新失败时不复原旧图，手动刷新只重新读取列表', async () => {
    const { api, props, ids, erase } = await fixture()
    render(<RetouchStudioHistory {...props} />)
    await ready()
    vi.spyOn(api, 'history').mockRejectedValueOnce({ code: 'Database' })
    fireEvent.click(remove())
    await act(async () => { fireEvent.click(confirm()) })
    expect(panel().getByRole('alert')).toHaveTextContent('索引')
    expect(thumbs()).toHaveLength(2)
    expect(thumbs()[0]).toHaveAccessibleName(/结果 2$/)
    await act(async () => { fireEvent.click(panel().getByLabelText('刷新微调历史')) })
    expect(panel().queryByRole('alert')).toBeNull()
    expect(thumbs()).toHaveLength(2)
    expect(erase).toHaveBeenCalledExactlyOnceWith([ids[0]])
    expect(props.onGalleryChange).toHaveBeenCalledExactlyOnceWith([ids[0]])
  })

  it('索引已提交但临时文件未清理时保留警告并刷新图库，避免重复删除', async () => {
    const { props, ids, erase, perform } = await fixture()
    erase.mockImplementationOnce(async selected => {
      await perform(selected)
      return '已从历史删除，部分临时文件未能清理。'
    })
    render(<RetouchStudioHistory {...props} />)
    await ready()
    fireEvent.click(remove())
    await act(async () => { fireEvent.click(confirm()) })
    expect(panel().getByRole('alert')).toHaveTextContent('部分临时文件未能清理')
    expect(thumbs()).toHaveLength(2)
    expect(props.onGalleryChange).toHaveBeenCalledExactlyOnceWith([ids[0]])
    expect(erase).toHaveBeenCalledTimes(1)
  })

  it('等待删除响应时锁定操作，连点只提交一次，刷新与删除交错时不回显已删版本', async () => {
    const { props, ids, rows, api, erase, perform } = await fixture()
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    erase.mockImplementationOnce(async selected => {
      await pending
      return perform(selected)
    })
    const view = render(<RetouchStudioHistory {...props} />)
    await ready()
    fireEvent.click(thumbs()[2])
    fireEvent.click(remove())
    const submit = confirm()
    fireEvent.click(submit)
    fireEvent.click(submit)
    expect(erase).toHaveBeenCalledExactlyOnceWith([ids[2]])
    expect(submit).toBeDisabled()
    expect(cancel()).toBeDisabled()
    expect(panel().getByLabelText('刷新微调历史')).toBeDisabled()
    expect(checks()[0]).toBeDisabled()
    expect(props.onGalleryChange).not.toHaveBeenCalled()
    let stale!: (versions: typeof rows) => void
    const read = vi.spyOn(api, 'history').mockReturnValueOnce(new Promise(resolve => { stale = resolve }))
    await act(async () => { view.rerender(<RetouchStudioHistory {...props} revision="new-result" />) })
    expect(read).toHaveBeenCalledTimes(1)
    await act(async () => release())
    await waitFor(() => expect(thumbs()).toHaveLength(2))
    await act(async () => stale(rows))
    expect(thumbs()).toHaveLength(2)
    expect(erase).toHaveBeenCalledTimes(1)
    expect(props.onGalleryChange).toHaveBeenCalledExactlyOnceWith([ids[2]])
    expect((await api.history()).map(row => row.image.id)).toEqual(ids.slice(0, 2))
    expect(remove()).toBeEnabled()
  })
})
