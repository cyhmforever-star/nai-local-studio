import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import App from '../App'
import { XySweepModal } from '../components/XySweepModal'
import { createPreviewIpc, PREVIEW_PNG_BASE64 } from '../lib/ipc'
import { createDefaultRecipe } from '../lib/recipe'
import type { TagWeightAdjustment } from '../types/domain'

const base = '正向提示词 (Base Prompt)'
const negative = '反向提示词 (Undesired Content)'
const stage = () => within(screen.getByLabelText('多角色空间提示词与 2D 舞台'))
const positive = (index: number) => stage().getByLabelText(`角色 #${index} 正向提示词`)
const remove = (index: number) => fireEvent.click(stage().getByLabelText(`移除角色 #${index}`))
const change = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } })

async function setup(client = createPreviewIpc()) {
  await client.upsertSnippet({ id: 'rim', name: '轮廓', text: 'rim light' })
  render(<App client={client} />)
  const insert = await screen.findByText('插入提示词')
  const add = stage().getByText('添加角色')
  return { insert, add }
}

describe('Prompt editor targets', () => {
  it('drops the deleted cursor and follows the surviving character through renumbering and additions', async () => {
    const { insert, add } = await setup()
    const names = ['iris', 'rose', 'violet']
    names.forEach((name, i) => {
      fireEvent.click(add)
      change(positive(i + 1), name)
    })
    fireEvent.click(stage().getAllByText('存为角色卡')[0])
    fireEvent.focus(positive(1))
    remove(1)
    expect(stage().queryByText('确认保存角色卡')).not.toBeInTheDocument()
    fireEvent.click(insert)
    expect(positive(1)).toHaveValue('rose')
    expect(screen.getByLabelText(base)).toHaveValue('rim light, ')

    fireEvent.focus(positive(2))
    remove(1)
    fireEvent.click(add)
    fireEvent.click(insert)
    expect(positive(1)).toHaveValue('violet, rim light, ')
    expect(positive(2)).toHaveValue('')
    expect(screen.getByLabelText(base)).toHaveValue('rim light, ')
  })

  it('keeps the name and reference choice when deleting either neighbour of a card draft', async () => {
    const client = createPreviewIpc()
    const { add } = await setup(client)
    fireEvent.change(screen.getByLabelText('上传精准参考图'), {
      target: { files: [new File(['example'], 'ref.png', { type: 'image/png' })] },
    })
    await screen.findByLabelText('启用精准参考 1')
    for (let i = 0; i < 3; i++) fireEvent.click(add)
    change(positive(2), 'violet')
    fireEvent.click(stage().getAllByText('存为角色卡')[1])
    change(stage().getByLabelText('角色 #2 角色卡名称'), '中间角色')
    fireEvent.click(stage().getByLabelText(/同时保存已启用/))
    remove(3)
    expect(stage().getByLabelText('角色 #2 角色卡名称')).toHaveValue('中间角色')
    remove(1)
    expect(stage().getByLabelText('角色 #1 角色卡名称')).toHaveValue('中间角色')
    expect(stage().getByLabelText(/同时保存已启用/)).not.toBeChecked()
    await act(async () => { fireEvent.click(stage().getByText('确认保存角色卡')) })
    expect(await client.listCharacterCards()).toMatchObject([
      { name: '中间角色', character: { prompt: 'violet' }, preciseReferences: [] },
    ])
  })

  it('falls back to Base when Medium disables the last focused UC editor', async () => {
    const { insert } = await setup()
    const uc = screen.getByLabelText(negative)
    change(uc, 'fog')
    fireEvent.focus(uc)
    fireEvent.click(screen.getByRole('button', { name: 'Medium (14步极速)' }))
    expect(uc).toBeDisabled()
    fireEvent.click(insert)
    expect(uc).toHaveValue('fog')
    expect(screen.getByLabelText(base)).toHaveValue('rim light, ')
    fireEvent.click(screen.getByRole('button', { name: 'High (标准高精)' }))
    fireEvent.focus(uc)
    fireEvent.click(insert)
    expect(uc).toHaveValue('fog, rim light, ')
  })

  it('keeps a failed quick-save draft and its opt-out while visiting the queue and gallery', async () => {
    const client = createPreviewIpc()
    let fail!: () => void
    vi.spyOn(client, 'upsertCharacterCard').mockReturnValueOnce(new Promise((_, reject) => {
      fail = () => reject({ code: 'Database' })
    }))
    const { add } = await setup(client)
    fireEvent.change(screen.getByLabelText('上传精准参考图'), {
      target: { files: [new File(['test'], 'ref.png', { type: 'image/png' })] },
    })
    await screen.findByLabelText('启用精准参考 1')
    fireEvent.click(add)
    change(positive(1), 'violet')
    fireEvent.click(stage().getByText('存为角色卡'))
    change(stage().getByLabelText('角色 #1 角色卡名称'), '紫罗兰')
    fireEvent.click(stage().getByLabelText(/同时保存已启用/))
    fireEvent.click(stage().getByText('确认保存角色卡'))
    fireEvent.click(screen.getByRole('tab', { name: /生成队列/ }))
    await act(async () => fail())
    fireEvent.click(screen.getByRole('button', { name: '图库' }))
    fireEvent.click(screen.getByRole('button', { name: '工作台' }))
    fireEvent.click(screen.getByRole('tab', { name: /提示词与多角色/ }))
    expect(stage().getByRole('alert')).toHaveTextContent('无法读写本地设置')
    expect(stage().getByLabelText('角色 #1 角色卡名称')).toHaveValue('紫罗兰')
    expect(stage().getByLabelText(/同时保存已启用/)).not.toBeChecked()
    await act(async () => { fireEvent.click(stage().getByText('确认保存角色卡')) })
    expect(stage().queryByText('确认保存角色卡')).not.toBeInTheDocument()
    expect(await client.listCharacterCards()).toMatchObject([
      { name: '紫罗兰', character: { prompt: 'violet' }, preciseReferences: [] },
    ])
  })

  it.each(['removed', 'renumbered'])('ignores a weight response for a %s editor slot', async (scenario) => {
    const client = createPreviewIpc()
    let finish!: (result: TagWeightAdjustment) => void
    const weight = vi.spyOn(client, 'adjustTagWeight').mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const { add } = await setup(client)
    fireEvent.click(add)
    const index = scenario === 'removed' ? 1 : 2
    if (index === 2) fireEvent.click(add)
    change(positive(index), 'iris')
    fireEvent.keyDown(positive(index), { key: 'ArrowUp', ctrlKey: true })
    expect(weight).toHaveBeenCalledOnce()
    remove(1)
    fireEvent.click(add)
    change(positive(index), 'rose')
    await act(async () => finish({ prompt: 'remote iris', selectionStart: 0, selectionEnd: 11 }))
    expect(positive(index)).toHaveValue('rose')
  })
})

describe('Mounted snippets', () => {
  it.each([
    ['X', 'hair, eyes\nblue, red', ['hair, eyes', 'blue, red']],
    ['Y', 'fog\nsnow\n', ['fog', 'snow']],
    ['X', 'sun, sky', ['sun', 'sky']],
  ] as const)('appends a separate snippet ID on the %s axis after %s', async (axis, input, existing) => {
    const submit = vi.fn()
    const client = createPreviewIpc()
    const snippet = await client.upsertSnippet({ id: 'local-id', name: '轮廓', text: 'rim light' })
    render(<XySweepModal recipe={createDefaultRecipe()} snippets={[snippet]} client={client}
      busy={false} submissionError="" onSubmitSweep={submit} onClose={vi.fn()} />)
    change(screen.getByLabelText(new RegExp(`^${axis} 轴变量`)), 'snippet')
    change(screen.getByLabelText(`${axis} 轴取值列表`), input)
    fireEvent.click(screen.getByRole('button', { name: '+ 轮廓' }))
    expect(screen.getByLabelText(`${axis} 轴取值列表`)).toHaveValue([...existing, 'id:local-id'].join('\n'))
    const scan = screen.getByRole('button', { name: /提交 XY 矩阵扫描/ })
    await waitFor(() => expect(scan).toBeEnabled())
    fireEvent.click(scan)
    expect(submit.mock.calls[0][0][axis.toLowerCase()].values).toEqual([...existing, 'id:local-id'])
  })

  it('displays and submits snippets in mounting order, independent of library order', async () => {
    const client = createPreviewIpc()
    await client.upsertSnippet({ id: 'a', name: 'A', text: 'warm' })
    await client.upsertSnippet({ id: 'b', name: 'B', text: 'cool' })
    const enqueue = vi.spyOn(client, 'enqueueGeneration').mockResolvedValue([])
    render(<App client={client} />)
    const [first, second] = await screen.findAllByText('挂载至配方')
    fireEvent.click(second)
    fireEvent.click(first)
    const bar = within(screen.getByLabelText('已挂载词条'))
    expect(bar.getAllByRole('button', { name: /^编辑挂载词条 / }).map((chip) => chip.textContent?.trim())).toEqual(['B', 'A'])
    const generate = screen.getByText('生成 / 加入队列')
    await waitFor(() => expect(generate).toBeEnabled())
    await act(async () => { fireEvent.click(generate) })
    expect(enqueue.mock.calls[0][0].snippetIds).toEqual(['b', 'a'])
  })

  it('clears the old cursor on archive restore and lets the user detach missing and repeated snippets', async () => {
    const client = createPreviewIpc()
    const recipe = createDefaultRecipe()
    recipe.characters = [{ enabled: true, prompt: 'restored', uc: '', position: null }]
    recipe.snippetIds = ['rim', 'missing', 'rim', 'other-missing']
    vi.spyOn(client, 'listArchivedImages').mockResolvedValue([{
      id: 'old', path: 'old.png', model: recipe.model, modelHash: null, seed: 7,
      width: 832, height: 1216, tags: [], starred: false, createdAt: 1, recipe,
      resolved: { prompt: '', negativePrompt: '', seed: 7, characters: [] },
    }])
    vi.spyOn(client, 'readArchivedImageDataUrl').mockResolvedValue(`data:image/png;base64,${PREVIEW_PNG_BASE64}`)
    const { insert, add } = await setup(client)
    fireEvent.click(add)
    fireEvent.focus(positive(1))
    fireEvent.click(await screen.findByText('逆向回填参数'))
    fireEvent.click(insert)
    expect(positive(1)).toHaveValue('restored')
    expect(screen.getByLabelText(base)).toHaveValue('rim light, ')
    const bar = within(screen.getByLabelText('已挂载词条'))
    expect(bar.getAllByRole('button', { name: /卸载/ })).toHaveLength(3)
    fireEvent.click(screen.getByRole('button', { name: '另有 1 项 · 词条缺失' }))
    fireEvent.click(bar.getByRole('button', { name: '缺失词条 #4 · 卸载' }))
    fireEvent.click(bar.getByRole('button', { name: '缺失词条 #2 · 卸载' }))
    expect(bar.getAllByText('轮廓')).toHaveLength(2)
    fireEvent.click(bar.getByRole('button', { name: '卸载词条 #1 轮廓' }))
    expect(bar.getAllByText('轮廓')).toHaveLength(1)
  })
})
