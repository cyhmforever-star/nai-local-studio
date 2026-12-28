import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import App from '../App'
import { createPreviewIpc, PREVIEW_PNG_BASE64 } from '../lib/ipc'
import { newPreset } from '../lib/library'
import { createDefaultRecipe } from '../lib/recipe'
import type { ArchiveEntry, GenerationRecipe, ReverseImportResult } from '../types/domain'

const base = '正向提示词 (Base Prompt)'
const negative = '反向提示词 (Undesired Content)'
const seed = '随机种子 Seed'
const character = { enabled: true, prompt: 'silver hair', uc: 'hat', position: null }
const archived: ArchiveEntry = {
  id: 'old-image', path: 'old.png', model: 'nai-diffusion-5-full', modelHash: null,
  seed: 42, width: 832, height: 1216, tags: [], starred: false, createdAt: 1,
  resolved: { prompt: 'old', negativePrompt: '', seed: 42, characters: [] },
}

function change(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

function deferred<T>() {
  let resolve!: (result: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function dropImage() {
  fireEvent.drop(screen.getByLabelText(base), {
    dataTransfer: { files: [new File(['fixture'], 'fixture.png', { type: 'image/png' })] },
  })
}

async function workbench() {
  const client = createPreviewIpc()
  await client.upsertTextPreset({ ...newPreset('prompt', 'sunrise', 'fog'), name: '清晨' })
  const coat = await client.upsertTextPreset({ ...newPreset('outfit', 'blue coat'), name: '大衣' })
  await client.upsertCharacterCard({ id: '', name: '初雪', character, vibes: [], preciseReferences: [] })
  const read = deferred<GenerationRecipe>()
  vi.spyOn(client, 'listArchivedImages').mockResolvedValue([archived])
  vi.spyOn(client, 'readArchivedImageDataUrl').mockResolvedValue(`data:image/png;base64,${PREVIEW_PNG_BASE64}`)
  vi.spyOn(client, 'getArchiveDetails').mockResolvedValue({
    prompt: 'old', negativePrompt: '', characters: [], steps: 23, sampler: 'k_euler', scale: 6, canExportVibe: false,
  })
  vi.spyOn(client, 'getArchivedRecipe').mockReturnValue(read.promise)
  render(<App client={client} />)
  const restore = await screen.findByRole('button', { name: '逆向回填参数' })
  return { client, restore, read, coat }
}

describe('Recipe restoration and local edits', () => {
  it('shows the archived outfit and both negative fields without consulting the wardrobe', async () => {
    const client = createPreviewIpc()
    const outfit = { name: '冬装', prompt: 'blue coat', negativePrompt: 'ribbon' }
    const recipe = { ...createDefaultRecipe(), characters: [{ ...character, outfit }] }
    vi.spyOn(client, 'listArchivedImages').mockResolvedValue([{ ...archived, recipe }])
    vi.spyOn(client, 'readArchivedImageDataUrl').mockResolvedValue(`data:image/png;base64,${PREVIEW_PNG_BASE64}`)
    render(<App client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: '图库' }))
    const inspector = within(await screen.findByLabelText('作品配方详情'))
    expect(await inspector.findByText('silver hair')).toBeVisible()
    expect(inspector.getByText(/反向：hat/)).toBeVisible()
    const snapshot = inspector.getByRole('group', { name: '角色 #1 归档穿搭' })
    expect(snapshot).toHaveTextContent('冬装')
    expect(snapshot).toHaveTextContent('blue coat')
    expect(snapshot).toHaveTextContent('反向：ribbon')
    expect(within(snapshot).queryByRole('button')).not.toBeInTheDocument()
    fireEvent.click(inspector.getByRole('button', { name: '回填配方至工作台' }))
    expect(await screen.findByLabelText('角色 #1 当前穿搭')).toHaveTextContent('blue coat')
    expect(screen.getByLabelText('角色 #1 正向提示词')).toHaveValue('silver hair')
  })

  it.each(['提示词组', '角色卡', '衣橱'])('keeps %s changes made while an archive recipe is loading', async (category) => {
    const { client, restore, read, coat } = await workbench()
    if (category === '衣橱') fireEvent.click(screen.getByRole('button', { name: '添加角色' }))
    fireEvent.click(restore)
    expect(client.getArchivedRecipe).toHaveBeenCalledWith(archived.id)
    fireEvent.click(screen.getByRole('tab', { name: category }))
    if (category === '衣橱') {
      change('穿搭目标角色', '0')
      fireEvent.click(screen.getByLabelText(`穿上 ${coat.name}`))
    } else {
      const name = category === '角色卡' ? '载入角色' : '应用提示词组 清晨'
      fireEvent.click(screen.getByRole('button', { name }))
    }
    await act(async () => read.resolve({ ...createDefaultRecipe(), prompt: 'old' }))
    expect(screen.queryByText(/已从归档作品/)).not.toBeInTheDocument()
    if (category === '衣橱') expect(screen.getByLabelText('角色 #1 当前穿搭')).toHaveTextContent('blue coat')
    if (category === '角色卡') expect(screen.getByLabelText('角色 #1 正向提示词')).toHaveValue('silver hair')
    if (category === '提示词组') expect(screen.getByLabelText(base)).toHaveValue('sunrise')
  })

  it('updates only the toggled import group, keeping edits, outfit and card draft intact', async () => {
    const { client, coat } = await workbench()
    change(seed, '19')
    const recipe = { ...createDefaultRecipe(), seed: 77, characters: [character] }
    vi.spyOn(client, 'reverseImportImage').mockResolvedValue({ recipe, source: 'fixture', warnings: [] })
    dropImage()
    const toggles = within(await screen.findByRole('group', { name: '选择导入字段' }))
    fireEvent.click(screen.getByRole('tab', { name: '提示词组' }))
    fireEvent.click(screen.getByLabelText('应用提示词组 清晨'))
    change('角色 #1 选择穿搭', coat.id)
    fireEvent.click(screen.getByRole('button', { name: '存为角色卡' }))
    change('角色 #1 角色卡名称', '新草稿')
    fireEvent.click(toggles.getByLabelText('Seed'))
    expect(screen.getByLabelText(seed)).toHaveValue('19')
    expect(screen.getByLabelText(base)).toHaveValue('sunrise')
    expect(screen.getByLabelText(negative)).toHaveValue('fog')
    expect(screen.getByLabelText('角色 #1 当前穿搭')).toHaveTextContent('blue coat')
    expect(screen.getByLabelText('角色 #1 角色卡名称')).toHaveValue('新草稿')
    change(base, 'new draft')
    fireEvent.click(toggles.getByLabelText('模型与采样'))
    fireEvent.click(toggles.getByLabelText('Vibe'))
    fireEvent.click(toggles.getByLabelText('Seed'))
    expect(screen.getByLabelText(seed)).toHaveValue('77')
    expect(screen.getByLabelText(base)).toHaveValue('new draft')
    expect(screen.getByLabelText('角色 #1 当前穿搭')).toHaveTextContent('blue coat')
    fireEvent.click(toggles.getByLabelText('多角色'))
    expect(screen.queryByLabelText('角色 #1 正向提示词')).not.toBeInTheDocument()
    expect(screen.getByLabelText(base)).toHaveValue('new draft')
    fireEvent.click(toggles.getByLabelText('提示词'))
    expect(screen.getByLabelText(base)).toHaveValue('')
  })

  it('ignores delayed file and archive results after editing and still allows a fresh restore', async () => {
    const { client, read, restore } = await workbench()
    const file = deferred<ReverseImportResult>()
    vi.spyOn(client, 'reverseImportImage').mockReturnValue(file.promise)
    fireEvent.click(restore)
    dropImage()
    await waitFor(() => expect(client.reverseImportImage).toHaveBeenCalled())
    change(base, 'edited while importing')
    await act(async () => read.resolve({ ...createDefaultRecipe(), prompt: 'old' }))
    await act(async () => file.resolve({ recipe: createDefaultRecipe(), source: 'fixture', warnings: [] }))
    expect(screen.getByLabelText(base)).toHaveValue('edited while importing')
    expect(screen.queryByRole('group', { name: '选择导入字段' })).not.toBeInTheDocument()
    fireEvent.click(restore)
    expect(await screen.findByDisplayValue('old')).toBeVisible()
  })
})
