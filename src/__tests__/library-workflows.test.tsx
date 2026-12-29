import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { describe, expect, it, vi } from 'vitest'
import App from '../App'
import { createPreviewIpc, createStudioIpc } from '../lib/ipc'
import { applyCharacterCard, newPreset } from '../lib/library'
import { createDefaultRecipe, MAX_REFERENCES } from '../lib/recipe'
import type { CharacterCard, TextPreset } from '../types/domain'

const card: CharacterCard = {
  id: 'saved',
  name: '雨夜',
  character: { enabled: false, position: null, prompt: 'silver hair', uc: 'hat,\nhelmet' },
  preciseReferences: [{
    imageBase64: 'AA==', kind: 'character', strength: 0.6, fidelity: 0.5,
    preferSameOutfit: false, enabled: true,
  }],
  vibes: [{
    id: 'rain', name: '雨', imageBase64: 'AA==', thumbnail: null, informationExtracted: 1,
    strength: 0.5, mask: null, encodings: [], enabled: true,
  }],
}

function change(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

const base = '正向提示词 (Base Prompt)'
const negative = '反向提示词 (Undesired Content)'
const button = (name: string) => screen.getByRole('button', { name })
const dialog = () => within(screen.getByRole('dialog'))
const dialogButton = (name: string) => dialog().getByRole('button', { name })

describe('Local creative library', () => {
  it('sends typed presets through the desktop command boundary', async () => {
    const draft = { ...newPreset('outfit', 'red scarf', 'ribbon'), name: '围巾' }
    const stored = { ...draft, id: 'outfit-1' }
    const commands = vi.fn((cmd: string) => {
      if (cmd === 'upsert_text_preset') return stored
      if (cmd === 'list_text_presets') return [stored]
      if (cmd === 'delete_text_preset') return
      throw Error('unexpected command')
    })
    mockIPC(commands)
    try {
      const client = createStudioIpc()
      expect(client.preview).toBe(false)
      expect(await client.upsertTextPreset(draft)).toEqual(stored)
      expect(await client.listTextPresets()).toEqual([stored])
      await client.deleteTextPreset(stored.id)
      expect(commands.mock.calls).toEqual([
        ['upsert_text_preset', { preset: draft }],
        ['list_text_presets', {}],
        ['delete_text_preset', { id: stored.id }],
      ])
    } finally {
      clearMocks()
    }
  })

  it('applies a negative-only pair while account refresh is pending, clearing Base only after confirmation', async () => {
    const client = createPreviewIpc()
    const initial = await client.getBootstrapState()
    initial.token = { hasToken: true, maskedToken: null }
    await client.upsertTextPreset({ ...newPreset('prompt', '', 'noise'), name: '降噪' })
    const refreshAccountState = vi.fn(() => new Promise<never>(() => {}))
    const user = userEvent.setup()
    render(<App client={{ ...client, preview: false, getBootstrapState: async () => initial, refreshAccountState }} />)
    await user.click(await screen.findByRole('tab', { name: '提示词组' }))
    expect(refreshAccountState).toHaveBeenCalledTimes(1)
    change(base, 'old')
    await user.click(button('应用提示词组 降噪'))
    expect(screen.getByLabelText(base)).toHaveValue('old')
    await user.click(dialogButton('确认替换'))
    expect(screen.getByLabelText(base)).toHaveValue('')
    expect(screen.getByLabelText(negative)).toHaveValue('noise')
  })

  it('detaches a mounted snippet only after deletion succeeds', async () => {
    const client = createPreviewIpc()
    await client.upsertSnippet({ id: '', name: '暖色', text: 'warm light' })
    const erase = vi.spyOn(client, 'deleteSnippet').mockRejectedValueOnce({ code: 'Database' })
    const user = userEvent.setup()
    render(<App client={client} />)
    await user.click(await screen.findByRole('button', { name: '挂载至配方' }))
    await user.click(screen.getByLabelText('删除词条 暖色'))
    await user.click(dialogButton('确认删除'))
    expect(dialog().getByRole('alert')).toHaveTextContent('磁盘')
    expect(screen.getByLabelText('已挂载词条')).toHaveTextContent('暖色')
    expect(await client.listSnippets()).toHaveLength(1)
    await user.click(dialogButton('确认删除'))
    expect(erase).toHaveBeenCalledTimes(2)
    expect(screen.queryByLabelText('已挂载词条')).not.toBeInTheDocument()
    expect(await client.listSnippets()).toHaveLength(0)
  })

  it('keeps a new snippet through gallery navigation and confirms before replacing its draft', async () => {
    const client = createPreviewIpc()
    const saved = await client.upsertSnippet({ id: '', name: '日出', text: 'sunrise' })
    vi.spyOn(client, 'upsertSnippet').mockRejectedValueOnce({ code: 'Database' })
    const user = userEvent.setup()
    render(<App client={client} />)
    await screen.findByLabelText('编辑词条 日出')
    change('词条名称', '日落')
    change('词条内容', 'sunset')
    await user.click(button('图库'))
    await user.click(button('工作台'))
    expect(screen.getByLabelText('词条内容')).toHaveValue('sunset')
    await user.click(screen.getByLabelText('编辑词条 日出'))
    expect(dialog().getByText(/日出/)).toBeVisible()
    await user.keyboard('{Escape}')
    expect(screen.getByLabelText('词条名称')).toHaveValue('日落')
    await user.click(screen.getByLabelText('编辑词条 日出'))
    await user.click(dialogButton('放弃草稿并编辑'))
    expect(screen.getByLabelText('词条内容')).toHaveValue('sunrise')
    change('词条名称', '晨光')
    await user.click(button('保存词条修改'))
    expect(screen.getByRole('alert')).toHaveTextContent('磁盘')
    await user.click(button('取消编辑'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(await client.listSnippets()).toEqual([saved])
  })

  it('preserves authored whitespace when renaming a snippet and rejects empty fragments', async () => {
    const client = createPreviewIpc()
    const saved = await client.upsertSnippet({ id: '', name: '原名', text: '  1.2::ink::,\n{mist}, \n' })
    const user = userEvent.setup()
    render(<App client={client} />)
    await user.click(await screen.findByLabelText('编辑词条 原名'))
    change('词条名称', '  水墨  ')
    await user.click(button('保存词条修改'))
    expect(await client.listSnippets()).toEqual([{ ...saved, name: '水墨' }])
    change('词条名称', '空白')
    change('词条内容', ', ,\n')
    expect(button('新建词条')).toBeDisabled()
  })

  it('keeps changes to card bindings on reselect and asks before editing another card', async () => {
    const client = createPreviewIpc()
    await client.upsertCharacterCard(structuredClone(card))
    await client.upsertCharacterCard({ ...card, id: 'other', name: '晴天' })
    const user = userEvent.setup()
    render(<App client={client} />)
    await user.click(await screen.findByRole('tab', { name: '角色卡' }))
    await user.click(screen.getByLabelText('编辑角色卡 雨夜'))
    await user.selectOptions(screen.getByLabelText('角色卡参考绑定'), 'none')
    await user.click(screen.getByLabelText('编辑角色卡 雨夜'))
    expect(screen.getByLabelText('角色卡参考绑定')).toHaveValue('none')
    await user.click(screen.getByLabelText('编辑角色卡 晴天'))
    await user.click(dialogButton('取消'))
    expect(screen.getByLabelText('角色卡名称')).toHaveValue('雨夜')
    expect(screen.getByLabelText('角色卡参考绑定')).toHaveValue('none')
    await user.selectOptions(screen.getByLabelText('角色卡参考绑定'), 'keep')
    await user.click(screen.getByLabelText('编辑角色卡 晴天'))
    expect(screen.getByLabelText('角色卡名称')).toHaveValue('晴天')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('retains the selected tab and edited wildcard across views, then updates only that record', async () => {
    const client = createPreviewIpc()
    const first = await client.upsertWildcard({ id: '', name: 'season', entries: ['winter'] })
    const second = await client.upsertWildcard({ id: '', name: 'time', entries: ['dawn'] })
    const user = userEvent.setup()
    render(<App client={client} />)
    await user.click(await screen.findByRole('tab', { name: '词条库' }))
    await user.keyboard('{End}')
    expect(screen.getByRole('tab', { name: '通配符' })).toHaveFocus()
    await user.click(screen.getByLabelText('编辑通配符 season'))
    change('通配符候选项', 'summer\nspring')
    await user.click(screen.getByLabelText('编辑通配符 time'))
    await user.click(dialogButton('取消'))
    change('搜索素材', 'WINTER')
    await user.click(button('图库'))
    await user.click(button('工作台'))
    expect(screen.getByLabelText('搜索素材')).toHaveValue('WINTER')
    expect(screen.getByLabelText('通配符候选项')).toHaveValue('summer\nspring')
    await user.click(button('更新通配符'))
    const wildcards = await client.listWildcards()
    expect(wildcards).toHaveLength(2)
    expect(wildcards).toEqual(expect.arrayContaining([
      { ...first, entries: ['summer', 'spring'] }, second,
    ]))
  })

  it('saves the selected artist text or the entire raw prompt, then appends only to Base', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc()
    const generate = vi.spyOn(client, 'enqueueGeneration')
    const imported = vi.spyOn(client, 'reverseImportImage')
    const view = render(<App client={client} />)
    const field = await screen.findByLabelText(base) as HTMLTextAreaElement
    const fragment = '1.25::artist:iris::,\n{ink}, ||雨|晴||'
    const text = `月光, ${fragment}, __sky__, `
    change(base, text)
    change(negative, 'blurry')
    field.setSelectionRange(4, 4 + fragment.length)
    await user.click(button('存为画师串'))
    expect(dialog().getByLabelText('画师串内容')).toHaveValue(fragment)
    expect(dialogButton('保存画师串')).toBeDisabled()
    change('画师串名称', '  Iris  ')
    await user.click(dialogButton('保存画师串'))
    expect(field).toHaveValue(text)
    field.setSelectionRange(2, 2)
    await user.click(button('存为画师串'))
    expect(dialog().getByLabelText('画师串内容')).toHaveValue(text)
    fireEvent.drop(screen.getByRole('dialog'), { dataTransfer: { files: [new File(['demo'], 'demo.png')] } })
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(imported).not.toHaveBeenCalled()
    expect(await client.listTextPresets()).toEqual([
      { id: expect.any(String), kind: 'artist', name: 'Iris', prompt: fragment, negativePrompt: '' },
    ])
    view.unmount()
    render(<App client={client} />)
    await user.click(await screen.findByRole('button', { name: '素材库' }))
    await user.click(screen.getByRole('tab', { name: /画师串/ }))
    change(base, 'moonlight, ')
    change(negative, 'blurry')
    await user.click(button('追加画师串 Iris'))
    expect(screen.getByLabelText(base)).toHaveValue(`moonlight, ${fragment}`)
    expect(screen.getByLabelText(negative)).toHaveValue('blurry')
    expect(generate).not.toHaveBeenCalled()
  })

  it('copies rather than moves a snippet, keeps a failed draft, and supports search, edit and confirmed delete', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc()
    const snippet = await client.upsertSnippet({ id: '', name: 'Ink', text: 'artist:mist' })
    await client.upsertTextPreset({ ...newPreset('artist', 'existing'), name: 'INK' })
    render(<App client={client} />)
    await user.click(await screen.findByLabelText('另存为画师串 Ink'))
    expect(dialog().getByLabelText('画师串内容')).toHaveValue(snippet.text)
    await user.click(dialogButton('保存画师串'))
    expect(dialog().getByRole('alert')).toHaveTextContent('同名素材')
    expect(dialog().getByLabelText('画师串名称')).toHaveValue('Ink')
    change('画师串名称', '雾色')
    await user.click(dialogButton('保存画师串'))
    await user.click(screen.getByRole('tab', { name: /画师串/ }))
    change('搜索素材', 'MIST')
    expect(screen.queryByLabelText('编辑画师串 INK')).not.toBeInTheDocument()
    await user.click(screen.getByLabelText('编辑画师串 雾色'))
    change('画师串内容', 'mist, misty forest')
    await user.click(dialogButton('更新画师串'))
    expect(screen.getByText('mist')).toBeVisible()
    expect(screen.getByText('misty forest')).toBeVisible()
    await user.click(button('展开全文 · 画师串 雾色'))
    expect(screen.getByText('mist, misty forest')).toBeVisible()
    change('搜索素材', '雾色')
    await user.click(screen.getByLabelText('删除画师串 雾色'))
    await user.click(dialogButton('取消'))
    await user.click(screen.getByLabelText('删除画师串 雾色'))
    await user.click(dialogButton('确认删除'))
    expect(screen.queryByLabelText('编辑画师串 雾色')).not.toBeInTheDocument()
    expect(await client.listTextPresets()).toEqual([expect.objectContaining({ name: 'INK', prompt: 'existing' })])
    expect(await client.listSnippets()).toEqual([snippet])
  })

  const positive = '  __sky__,\n||a|b||, "标题"  '
  const uc = 'noisy,\nblur, '

  it('copies both authored fields in Medium without mounted or expanded text', async () => {
    const client = createPreviewIpc()
    const user = userEvent.setup()
    await client.upsertSnippet({ id: 'light', name: '光', text: 'rim light' })
    render(<App client={client} />)
    await user.click(await screen.findByRole('button', { name: '挂载至配方' }))
    change(base, positive)
    change(negative, uc)
    await user.click(button('Medium (14步极速)'))
    await user.click(button('保存提示词组'))
    expect(dialog().getByLabelText('提示词组正向词')).toHaveValue(positive)
    expect(dialog().getByLabelText('提示词组反向词')).toHaveValue(uc)
    change('提示词组名称', '雨天')
    await user.click(dialogButton('保存提示词组'))
    expect(await client.listTextPresets()).toEqual([
      { id: expect.any(String), kind: 'prompt', name: '雨天', prompt: positive, negativePrompt: uc },
    ])
    await user.click(button('High (标准高精)'))
    expect(screen.getByLabelText(negative)).toHaveValue(uc)
  })

  it('confirms replacement of both fields and preserves other settings across tabs', async () => {
    const client = createPreviewIpc()
    const user = userEvent.setup()
    await client.upsertSnippet({ id: 'light', name: '光', text: 'rim light' })
    await client.upsertTextPreset({ ...newPreset('prompt', positive, uc), name: '雨天' })
    render(<App client={client} />)
    await user.click(await screen.findByRole('button', { name: '挂载至配方' }))
    change(base, 'old')
    change(negative, 'old UC')
    change('随机种子 Seed', '121212')
    await user.click(button('添加角色'))
    change('角色 #1 正向提示词', 'bob cut')
    await user.click(screen.getByRole('tab', { name: /提示词组/ }))
    await user.click(screen.getByRole('tab', { name: /生成队列/ }))
    await user.click(button('应用提示词组 雨天'))
    await user.click(dialogButton('取消'))
    await user.click(screen.getByRole('tab', { name: /提示词与多角色/ }))
    expect(screen.getByLabelText(base)).toHaveValue('old')
    expect(screen.getByLabelText(negative)).toHaveValue('old UC')
    await user.click(screen.getByRole('tab', { name: /生成队列/ }))
    await user.click(button('应用提示词组 雨天'))
    await user.click(dialogButton('确认替换'))
    expect(screen.getByLabelText(base)).toHaveValue(positive)
    expect(screen.getByLabelText(negative)).toHaveValue(uc)
    expect(screen.getByLabelText('随机种子 Seed')).toHaveValue('121212')
    expect(screen.getByLabelText('角色 #1 正向提示词')).toHaveValue('bob cut')
    expect(screen.getByLabelText('已挂载词条')).toHaveTextContent('光')
  })

  it('allows a retry on read failure and merges a delayed read with newer writes without double-submitting', async () => {
    const client = createPreviewIpc()
    const previous = await client.upsertTextPreset({ ...newPreset('artist', 'old'), name: '原有' })
    let finishRead!: (items: TextPreset[]) => void
    const slow = new Promise<TextPreset[]>((resolve) => { finishRead = resolve })
    vi.spyOn(client, 'listTextPresets').mockRejectedValueOnce({ code: 'Database' }).mockReturnValueOnce(slow)
    const upsert = client.upsertTextPreset
    let complete!: () => void
    const pending = new Promise<void>((resolve) => { complete = resolve })
    const write = vi.spyOn(client, 'upsertTextPreset').mockRejectedValueOnce({ code: 'Database' })
      .mockImplementationOnce(async (preset) => { await pending; return upsert(preset) })
    const user = userEvent.setup()
    render(<App client={client} />)
    await user.click(await screen.findByRole('tab', { name: /画师串/ }))
    await user.click(button('重试读取素材'))
    await user.click(button('新建画师串'))
    change('画师串内容', ',  , ')
    change('画师串名称', '新建')
    expect(dialogButton('保存画师串')).toBeDisabled()
    change('画师串内容', 'watercolor')
    await user.click(dialogButton('保存画师串'))
    expect(dialog().getByRole('alert')).toHaveTextContent('磁盘')
    expect(dialog().getByLabelText('画师串内容')).toHaveValue('watercolor')
    await user.dblClick(dialogButton('保存画师串'))
    await user.keyboard('{Escape}')
    expect(dialogButton('取消')).toBeDisabled()
    expect(write).toHaveBeenCalledTimes(2)
    await act(async () => complete())
    await act(async () => finishRead([previous]))
    expect(button('追加画师串 原有')).toBeVisible()
    expect(button('追加画师串 新建')).toBeVisible()
  })
})

describe('Wardrobe', () => {
  it('does not retarget a selected outfit to the next character when its target is removed', async () => {
    const client = createPreviewIpc()
    await client.upsertTextPreset({ ...newPreset('outfit', 'coat'), name: '大衣' })
    const user = userEvent.setup()
    render(<App client={client} />)
    await user.click(await screen.findByRole('tab', { name: '衣橱' }))
    const add = button('添加角色')
    await user.click(add)
    await user.click(add)
    await user.selectOptions(screen.getByLabelText('穿搭目标角色'), '0')
    const wear = screen.getByLabelText('穿上 大衣')
    expect(wear).toBeEnabled()
    await user.click(screen.getByLabelText('移除角色 #1'))
    expect(wear).toBeDisabled()
    expect(screen.getByLabelText('穿搭目标角色')).toHaveValue('-1')
  })

  it('captures only the selected clothing and changes the intended character', async () => {
    const client = createPreviewIpc()
    const user = userEvent.setup()
    await client.upsertTextPreset({ ...newPreset('outfit', 'blue coat'), name: '大衣' })
    render(<App client={client} />)
    await user.click(await screen.findByRole('tab', { name: /衣橱/ }))
    expect(button('穿上 大衣')).toBeDisabled()
    expect(screen.getByText(/请先添加角色/)).toBeVisible()
    await user.click(button('添加角色'))
    await user.click(button('添加角色'))
    const first = screen.getByLabelText('角色 #1 正向提示词') as HTMLTextAreaElement
    change('角色 #1 正向提示词', 'bob, red scarf')
    change('角色 #2 正向提示词', 'silver hair')
    change('角色 #2 反向词 (UC)', 'hat')
    const saveOutfit = button('角色 #1 存入衣橱')
    await user.click(saveOutfit)
    expect(dialog().getByLabelText('穿搭正向词')).toHaveValue('')
    await user.click(dialogButton('取消'))
    first.setSelectionRange(5, first.value.length)
    await user.click(saveOutfit)
    expect(dialog().getByLabelText('穿搭正向词')).toHaveValue('red scarf')
    change('穿搭名称', '围巾')
    change('穿搭反向词', 'ribbon')
    await user.click(dialogButton('保存穿搭'))
    await user.selectOptions(screen.getByLabelText('穿搭目标角色'), '1')
    await user.click(button('穿上 围巾'))
    expect(first).toHaveValue('bob, red scarf')
    expect(screen.queryByLabelText('角色 #1 当前穿搭')).not.toBeInTheDocument()
    expect(screen.getByLabelText('角色 #2 当前穿搭')).toHaveTextContent('red scarf')
    expect(screen.getByLabelText('角色 #2 当前穿搭')).toHaveTextContent('ribbon')
    expect(screen.getByLabelText('角色 #2 正向提示词')).toHaveValue('silver hair')
    expect(screen.getByLabelText('角色 #2 反向词 (UC)')).toHaveValue('hat')
  })

  it('replaces clothing and keeps independent snapshots through edits, deletion, card save and reuse', async () => {
    const client = createPreviewIpc()
    const user = userEvent.setup()
    const coat = await client.upsertTextPreset({ ...newPreset('outfit', 'blue coat'), name: '大衣' })
    await client.upsertTextPreset({ ...newPreset('outfit', 'red scarf', 'ribbon'), name: '围巾' })
    render(<App client={client} />)
    await user.click(await screen.findByRole('tab', { name: /衣橱/ }))
    const add = button('添加角色')
    await user.click(add)
    await user.click(add)
    change('角色 #2 正向提示词', 'silver hair')
    change('角色 #2 反向词 (UC)', 'hat')
    const stage = within(screen.getByLabelText('多角色空间提示词与 2D 舞台'))
    const picker = stage.getByLabelText('角色 #2 选择穿搭')
    fireEvent.change(picker, { target: { value: coat.id } })
    expect(screen.getByLabelText('角色 #2 当前穿搭')).toHaveTextContent('blue coat')
    await user.selectOptions(picker, within(picker).getByRole('option', { name: '围巾' }))
    await user.click(screen.getByLabelText('编辑穿搭 围巾'))
    change('穿搭正向词', 'green scarf')
    await user.click(dialogButton('更新穿搭'))
    expect(screen.getByLabelText('角色 #2 当前穿搭')).toHaveTextContent('red scarf')
    await user.click(screen.getByLabelText('删除穿搭 围巾'))
    await user.click(dialogButton('确认删除'))
    expect(screen.getByLabelText('角色 #2 当前穿搭')).toHaveTextContent('ribbon')
    await user.click(stage.getAllByRole('button', { name: '存为角色卡' })[1])
    change('角色 #2 角色卡名称', '初雪')
    await user.click(stage.getByRole('button', { name: '确认保存角色卡' }))
    const [saved] = await client.listCharacterCards()
    expect(saved.character).toMatchObject({
      prompt: 'silver hair', uc: 'hat', outfit: { name: '围巾', prompt: 'red scarf', negativePrompt: 'ribbon' },
    })
    await user.click(screen.getByLabelText('角色 #2 移除穿搭'))
    expect(screen.queryByLabelText('角色 #2 当前穿搭')).not.toBeInTheDocument()
    expect(screen.getByLabelText('角色 #2 正向提示词')).toHaveValue('silver hair')
    expect(screen.getByLabelText('角色 #2 反向词 (UC)')).toHaveValue('hat')
    await user.click(screen.getByRole('tab', { name: /角色卡/ }))
    change('搜索素材', 'ribbon')
    await user.click(within(screen.getByLabelText('素材库')).getByRole('button', { name: '载入角色' }))
    expect(screen.getByLabelText('角色 #3 当前穿搭')).toHaveTextContent('red scarf')
    expect(screen.getByLabelText('角色 #3 反向词 (UC)')).toHaveValue('hat')
  })
})

describe('Character Cards', () => {
  it('retains existing Vibe settings, compares sources without IDs and rejects overflowing cards atomically', () => {
    const recipe = createDefaultRecipe()
    const current = { ...card.vibes[0], strength: 0.2 }
    const legacy = { ...current, id: '' }
    const other = { ...legacy, imageBase64: 'AQ==' }
    recipe.vibes = [current, legacy]
    const result = applyCharacterCard(recipe, { ...card, vibes: [...card.vibes, { ...legacy }, other] })
    if (typeof result === 'string') throw new Error(result)
    expect(result.vibes).toEqual([current, legacy, other])
    expect(result.vibes[2]).not.toBe(other)
    expect(recipe.vibes).toEqual([current, legacy])

    recipe.vibes = Array.from({ length: MAX_REFERENCES }, (_, i) => ({ ...current, id: String(i) }))
    expect(applyCharacterCard(recipe, card)).toContain('未更改配方')
    expect(recipe.vibes).toHaveLength(MAX_REFERENCES)
    expect(recipe.characters).toEqual([])
    expect(recipe.preciseReferences).toEqual([])
  })

  it('closes a pending save when an imported recipe replaces the character at the same index', async () => {
    const client = createPreviewIpc()
    const restored = createDefaultRecipe()
    restored.characters = [{ enabled: true, prompt: 'new character', uc: '', position: null }]
    vi.spyOn(client, 'reverseImportImage').mockResolvedValue({ recipe: restored, source: 'fixture', warnings: [] })
    const user = userEvent.setup()
    render(<App client={client} />)
    await user.click(await screen.findByRole('button', { name: '添加角色' }))
    change('角色 #1 正向提示词', 'old character')
    await user.click(button('存为角色卡'))
    change('角色 #1 角色卡名称', '旧角色')
    await user.upload(screen.getByLabelText('导入配方（图片 / Vibe）'), new File(['fixture'], 'fixture.png', { type: 'image/png' }))
    await screen.findByDisplayValue('new character')
    expect(screen.queryByLabelText('角色 #1 角色卡名称')).not.toBeInTheDocument()
    expect(await client.listCharacterCards()).toEqual([])
  })

  it('edits only authored fields by default, preserving AI placement, enabled state and bindings', async () => {
    const client = createPreviewIpc()
    await client.upsertCharacterCard(structuredClone(card))
    const user = userEvent.setup()
    render(<App client={client} />)
    await user.click(await screen.findByRole('tab', { name: /角色卡/ }))
    await user.click(await screen.findByLabelText('编辑角色卡 雨夜'))
    change('角色卡名称', '雨夜 · 修订')
    await user.click(screen.getByRole('button', { name: '更新角色卡' }))
    expect(await client.listCharacterCards()).toEqual([{ ...card, name: '雨夜 · 修订' }])
    await user.click(screen.getByLabelText('编辑角色卡 雨夜 · 修订'))
    await user.selectOptions(screen.getByLabelText('角色卡参考绑定'), 'none')
    await user.click(screen.getByRole('button', { name: '更新角色卡' }))
    expect(await client.listCharacterCards()).toEqual([
      { ...card, name: '雨夜 · 修订', preciseReferences: [], vibes: [] },
    ])
  })

  it('does not save blank characters or silently move an open save form to the wrong character', async () => {
    const client = createPreviewIpc()
    const save = vi.spyOn(client, 'upsertCharacterCard')
    const user = userEvent.setup()
    render(<App client={client} />)
    const add = await screen.findByRole('button', { name: '添加角色' })
    await user.click(add)
    await user.click(screen.getByRole('button', { name: '存为角色卡' }))
    expect(screen.getByRole('button', { name: '确认保存角色卡' })).toBeDisabled()
    await user.click(add)
    change('角色 #2 正向提示词', 'black hair')
    await user.click(screen.getByLabelText('移除角色 #1'))
    expect(screen.queryByLabelText('角色 #1 角色卡名称')).not.toBeInTheDocument()
    expect(save).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '存为角色卡' }))
    change('角色 #1 角色卡名称', '新角色')
    await user.click(screen.getByRole('button', { name: '确认保存角色卡' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect((await client.listCharacterCards())[0].character.prompt).toBe('black hair')
  })
})
