import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { GalleryView } from '../components/GalleryView'
import { createPreviewIpc, PREVIEW_PNG_BASE64, type StudioIpc } from '../lib/ipc'
import { createDefaultRecipe } from '../lib/recipe'
import { useArchiveMedia } from '../lib/useArchiveMedia'
import type { ArchiveEntry, ArchivedImage } from '../types/domain'

const settings = {
  archiveDir: '', anlasGuardrailEnabled: true, defaultModel: 'nai-diffusion-5-full' as const,
  streamPreviews: true, requestIntervalMs: 1000,
}
const imageUrl = 'data:image/png;base64,' + PREVIEW_PNG_BASE64

function entry(index: number): ArchivedImage {
  const recipe = { ...createDefaultRecipe(), prompt: 'mist, __sky__', seed: index }
  return {
    id: 'id-' + index, seed: index, model: recipe.model, path: '/test/' + index + '.png',
    width: 832, height: 1216, createdAt: 1700000000, modelHash: null, tags: ['mist', 'sun'],
    recipe, resolved: { prompt: 'mist, sun', negativePrompt: 'blur', seed: index, characters: [] },
    starred: false,
  }
}

function gallery(images: ArchiveEntry[], preview = true, currentBase?: string) {
  const client: StudioIpc = {
    ...createPreviewIpc(),
    preview,
    listArchivedImages: vi.fn(async ({ offset = 0, limit = 50 } = {}) => images.slice(offset, offset + limit)),
    readArchivedImageDataUrl: vi.fn(async () => imageUrl),
    readArchiveThumbnail: vi.fn(async () => imageUrl),
  }
  const choose = vi.fn()
  const remove = vi.fn(async () => {})
  const toggle = vi.fn(async () => {})
  const scan = vi.fn(async () => {})
  const restore = vi.fn()
  const setBase = vi.fn()
  function Harness({ revision }: { revision: number }) {
    const [page, setPage] = useState<ArchiveEntry[]>([])
    const [baseUrl, setBaseUrl] = useState(currentBase)
    const media = useArchiveMedia(client, settings.archiveDir, 0, [], page)
    return <GalleryView
      client={client} settings={settings} busy={false} revision={revision}
      images={page} onPageLoaded={setPage}
      thumbnails={media.thumbnails} inspections={media.inspections}
      onEnsureThumbnail={media.ensureThumbnail} onEnsureImage={media.ensureImage}
      onChooseDirectory={choose} onReindexArchive={scan} onToggleStar={toggle}
      onDeleteImage={remove} onRestoreToWorkbench={restore}
      baseImageUrl={baseUrl} onUseBase={(value) => { setBase(value); setBaseUrl(value) }}
    />
  }
  let revision = 0
  const { rerender } = render(<Harness revision={revision} />)
  return { client, choose, remove, toggle, scan, restore, setBase, invalidate: () => rerender(<Harness revision={++revision} />) }
}

const button = (name: string) => screen.getByRole('button', { name })
const findButton = (name: string) => screen.findByRole('button', { name })

describe('Gallery browsing and recovery', () => {
  it('exposes a single directory action even when the gallery is empty', async () => {
    const { choose } = gallery([])
    await screen.findByText('还没有归档作品')
    fireEvent.click(button('选择归档目录'))
    expect(choose).toHaveBeenCalledOnce()
  })

  it('retries the failed page at the same offset, without a full reindex', async () => {
    const user = userEvent.setup()
    const { client, scan } = gallery(Array.from({ length: 51 }, (_, i) => entry(i)))
    const next = await findButton('下一页')
    vi.mocked(client.listArchivedImages).mockRejectedValueOnce({ code: 'Database' })
    await user.click(next)
    expect(await screen.findByRole('alert')).toHaveTextContent('读取图库失败')
    await user.click(button('重试读取图库'))
    expect(await screen.findByText('第 2 页')).toBeVisible()
    expect(screen.getByRole('listitem')).toHaveAttribute('data-image-id', 'id-50')
    expect(vi.mocked(client.listArchivedImages).mock.calls.map(([args]) => args?.offset)).toEqual([0, 50, 50])
    expect(scan).not.toHaveBeenCalled()
  })

  it('returns to the previous page and dismisses deletion when the last result disappears', async () => {
    const user = userEvent.setup()
    const entries = Array.from({ length: 51 }, (_, i) => entry(i))
    const { client, remove, invalidate } = gallery(entries)
    await user.click(await findButton('下一页'))
    await screen.findByText('第 2 页')
    await user.click(button('删除记录'))
    expect(screen.getByRole('dialog', { name: '删除归档记录' })).toHaveTextContent('Seed 50')
    entries.pop()
    invalidate()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await screen.findByText('50 张 PNG')
    expect(button('V5 Full Seed 0')).toHaveAttribute('aria-pressed', 'true')
    expect(vi.mocked(client.listArchivedImages).mock.calls.map(([args]) => args?.offset)).toEqual([0, 50, 50, 0])
    expect(remove).not.toHaveBeenCalled()
  })

  it('blocks actions on old results until the next filter resolves and clears all filters together', async () => {
    const { client, restore, setBase } = gallery([entry(10)])
    fireEvent.load(within(await findButton('放大预览')).getByRole('img'))
    expect(button('设为底图')).toBeEnabled()
    let complete!: (entries: ArchiveEntry[]) => void
    vi.mocked(client.listArchivedImages).mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
    fireEvent.change(screen.getByLabelText('搜索归档图片'), { target: { value: 'mist' } })
    await waitFor(() => expect(complete).toBeDefined())
    expect(button('回填配方至工作台')).toBeDisabled()
    expect(button('设为底图')).toBeDisabled()
    expect(button('删除记录')).toBeDisabled()
    fireEvent.click(button('回填配方至工作台'))
    fireEvent.click(button('设为底图'))
    expect(setBase).not.toHaveBeenCalled()
    expect(restore).not.toHaveBeenCalled()
    await act(async () => complete([entry(20)]))
    fireEvent.click(button('仅看收藏'))
    fireEvent.click(button('清除筛选'))
    await waitFor(() => expect(client.listArchivedImages).toHaveBeenLastCalledWith(expect.objectContaining({
      offset: 0, starredOnly: false, model: null, tag: null, searchQuery: null,
    })))
    expect(screen.getByLabelText('搜索归档图片')).toHaveValue('')
  })

  it('uses the selected decoded original as the base without restoring its recipe', async () => {
    const { client, restore, setBase } = gallery([entry(20), entry(21)], false)
    const secondOriginal = 'data:image/png;base64,' + btoa('original-21')
    vi.mocked(client.readArchiveThumbnail).mockResolvedValue('data:image/png;base64,' + btoa('thumb'))
    let complete!: (url: string) => void
    vi.mocked(client.readArchivedImageDataUrl).mockResolvedValueOnce(imageUrl)
      .mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
    fireEvent.load(within(await findButton('放大预览')).getByRole('img'))
    expect(button('设为底图')).toBeEnabled()
    fireEvent.click(button('V5 Full Seed 21'))
    expect(button('设为底图')).toBeDisabled()
    fireEvent.click(button('设为底图'))
    await act(async () => complete(secondOriginal))
    expect(button('设为底图')).toBeDisabled()
    const preview = within(button('放大预览')).getByRole('img')
    expect(preview).toHaveAttribute('src', secondOriginal)
    fireEvent.load(preview)
    fireEvent.click(button('设为底图'))
    expect(setBase).toHaveBeenCalledExactlyOnceWith(secondOriginal)
    expect(restore).not.toHaveBeenCalled()
    expect(button('已用作底图')).toBeDisabled()
    fireEvent.click(button('已用作底图'))
    expect(setBase).toHaveBeenCalledOnce()
    expect(button('回填配方至工作台')).toBeEnabled()
  })

  it('keeps the base action disabled on a failed read or decode, including a late result for another tile', async () => {
    const { client, setBase } = gallery([entry(20), entry(21)], false)
    let complete!: (url: string) => void
    vi.mocked(client.readArchivedImageDataUrl)
      .mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
      .mockRejectedValueOnce({ code: 'Io' })
    fireEvent.click(await findButton('V5 Full Seed 21'))
    await findButton('重试预览')
    await act(async () => complete(imageUrl))
    expect(button('设为底图')).toBeDisabled()
    fireEvent.click(button('重试预览'))
    fireEvent.error(within(await findButton('放大预览')).getByRole('img'))
    expect(button('设为底图')).toBeDisabled()
    fireEvent.click(button('设为底图'))
    expect(setBase).not.toHaveBeenCalled()
  })

  it('recognizes the current base from an archived raw PNG without enabling a duplicate action', async () => {
    const { setBase } = gallery([entry(22)], false, PREVIEW_PNG_BASE64)
    fireEvent.load(within(await findButton('放大预览')).getByRole('img'))
    expect(button('已用作底图')).toBeDisabled()
    fireEvent.click(button('已用作底图'))
    expect(setBase).not.toHaveBeenCalled()
  })

  it('supports keyboard selection, uncropped viewing and only one star action per item', async () => {
    const user = userEvent.setup()
    const { client } = gallery([entry(1), entry(2), entry(3)])
    const grid = await screen.findByRole('list', { name: '归档作品网格' })
    expect(screen.getAllByRole('button', { name: /^(加入收藏|收藏 \d+)$/ })).toHaveLength(3)
    const first = within(grid).getByRole('button', { name: 'V5 Full Seed 1' })
    first.focus()
    await user.keyboard('{ArrowRight}')
    expect(button('V5 Full Seed 2')).toHaveFocus()
    expect(await screen.findByText('mist, __sky__')).toBeVisible()
    await user.keyboard('{Enter}')
    const dialog = within(await screen.findByRole('dialog', { name: '作品大图' }))
    expect(dialog.getByText('2 / 3')).toBeVisible()
    await user.click(dialog.getByRole('button', { name: '实际尺寸' }))
    expect(dialog.getByRole('button', { name: '适应窗口' })).toBeVisible()
    await user.click(dialog.getByRole('button', { name: '下一张' }))
    expect(dialog.getByText('3 / 3')).toBeVisible()
    expect(dialog.getByRole('button', { name: '下一张' })).toBeDisabled()
    await user.click(dialog.getByRole('button', { name: '关闭大图' }))
    expect(button('V5 Full Seed 3')).toHaveAttribute('aria-pressed', 'true')
    expect(client.readArchivedImageDataUrl).toHaveBeenCalledTimes(3)
  })

  it('allows an explicit preview retry and only deletes a file after its PNG actually loaded', async () => {
    const user = userEvent.setup()
    const { client, remove } = gallery([entry(12)], false)
    vi.mocked(client.readArchivedImageDataUrl).mockRejectedValueOnce({ code: 'Io' })
    await user.click(await findButton('重试预览'))
    expect(client.readArchivedImageDataUrl).toHaveBeenCalledTimes(2)
    await user.click(button('删除记录'))
    expect(button('同时删除本地 PNG')).toBeDisabled()
    expect(screen.getByRole('dialog')).toHaveTextContent('只能移出索引')
    await user.click(button('取消'))
    const preview = within(button('放大预览')).getByRole('img')
    fireEvent.load(preview)
    await user.click(button('删除记录'))
    expect(screen.getByRole('dialog')).toHaveTextContent('无法撤销')
    await user.click(button('同时删除本地 PNG'))
    expect(remove).toHaveBeenCalledWith('id-12', true)
    expect(remove).toHaveBeenCalledOnce()
  })

  it('does not reopen a viewer after a refresh removes and later returns its image', async () => {
    const user = userEvent.setup()
    const entries = [entry(41), entry(42)]
    const { invalidate } = gallery(entries)
    await user.click(await findButton('放大预览'))
    expect(screen.getByRole('dialog', { name: '作品大图' })).toBeVisible()
    entries.shift()
    invalidate()
    await screen.findByText('1 张 PNG')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    entries.unshift(entry(41))
    invalidate()
    await screen.findByText('2 张 PNG')
    await user.click(button('V5 Full Seed 41'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('distinguishes an empty authored field from the text resolved for generation', async () => {
    const row = entry(4)
    row.recipe.prompt = ''
    gallery([row])
    await findButton('展开后')
    expect(screen.getByText('未填写')).toBeVisible()
    expect(screen.queryByText('mist, sun')).not.toBeInTheDocument()
    fireEvent.click(button('展开后'))
    expect(screen.getByText('mist, sun')).toBeVisible()
    expect(screen.getByText('blur')).toBeVisible()
    fireEvent.click(button('原始配方'))
    expect(screen.getByText('未填写')).toBeVisible()
  })

  it('locks duplicate writes while a scan is in flight', async () => {
    const { scan } = gallery([entry(1)])
    await findButton('删除记录')
    let finish!: () => void
    scan.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    fireEvent.click(button('重新扫描归档目录'))
    expect(button('重新扫描归档目录')).toBeDisabled()
    fireEvent.click(button('重新扫描归档目录'))
    expect(scan).toHaveBeenCalledOnce()
    await act(async () => finish())
    expect(button('重新扫描归档目录')).toBeEnabled()
  })
})
