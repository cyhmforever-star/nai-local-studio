import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { LibraryPanel } from '../components/LibraryPanel'
import { PresetEditor } from '../components/LibraryDialog'
import { createPreviewIpc, type StudioIpc } from '../lib/ipc'
import { applyCharacterCard, makeCharacterCard, newPreset } from '../lib/library'
import { createDefaultRecipe } from '../lib/recipe'
import { useLibrary } from '../lib/useLibrary'
import type { GenerationRecipe, VibeItem } from '../types/domain'

function Panel({ client, recipe = createDefaultRecipe(), apply = vi.fn() }: {
  client: StudioIpc
  recipe?: GenerationRecipe
  apply?: () => void
}) {
  const library = useLibrary(client, vi.fn())
  return (
    <>
      <LibraryPanel recipe={recipe} library={library} onToggleSnippetId={vi.fn()}
        onInsertPromptToken={vi.fn()} onApplyPreset={apply} onApplyCharacterCard={vi.fn()} />
      {library.draft && <PresetEditor initial={library.draft} library={library} />}
    </>
  )
}

const tab = (name: string) => screen.getByRole('tab', { name })
const button = (name: string) => screen.getByRole('button', { name })
const field = (label: string) => screen.getByLabelText(label)
const change = (label: string, value: string) => fireEvent.change(field(label), { target: { value } })

describe('Library controls', () => {
  it('matches legacy Vibes by their typed fields regardless of object key order', () => {
    const recipe = createDefaultRecipe('nai-diffusion-4-5-full')
    const encoding = { model: recipe.model, paramsSha256: 'test', encoding: 'fixture' }
    const vibe: VibeItem = {
      id: '', name: 'sunrise', imageBase64: 'AA==', thumbnail: null, informationExtracted: 0.8,
      strength: 0.5, mask: null, encodings: [encoding], enabled: true,
    }
    recipe.vibes.push(vibe)
    const card = makeCharacterCard(recipe, '旧角色', { prompt: 'bob', uc: '', enabled: true, position: null }, 'none')
    card.vibes = [
      { ...vibe, encodings: [{ encoding: 'fixture', model: recipe.model, paramsSha256: 'test' }] },
      { ...vibe, encodings: [{ ...encoding, paramsSha256: 'different' }] },
      { ...vibe, strength: 0.2 },
    ]
    const result = applyCharacterCard(recipe, card)
    if (typeof result === 'string') throw new Error(result)
    expect(result.vibes).toEqual([vibe, card.vibes[1], card.vibes[2]])
    expect(recipe.vibes).toEqual([vibe])
  })

  it('invalidates a confirmation if new prompt text arrives while the dialog is open', async () => {
    const client = createPreviewIpc()
    const apply = vi.fn()
    const recipe = { ...createDefaultRecipe(), prompt: 'old' }
    await client.upsertTextPreset({ ...newPreset('prompt', 'misty hills'), name: '雾' })
    const view = render(<Panel client={client} recipe={recipe} apply={apply} />)
    fireEvent.click(tab('提示词组'))
    fireEvent.click(await screen.findByLabelText('应用提示词组 雾'))
    expect(button('确认替换')).toBeEnabled()
    view.rerender(<Panel client={client} recipe={{ ...recipe, negativePrompt: 'new' }} apply={apply} />)
    expect(button('确认替换')).toBeDisabled()
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('已变化')
    fireEvent.click(button('取消'))
    expect(apply).not.toHaveBeenCalled()
  })

  it('searches multiple fields of one entry, supports full-width input and keeps drafts when clearing', async () => {
    const client = createPreviewIpc()
    await client.upsertSnippet({ id: '', name: '夜幕', text: 'Moonlight, blue sky' })
    await client.upsertSnippet({ id: '', name: '黄昏', text: 'moonlight, sunset' })
    render(<Panel client={client} />)
    fireEvent.click(await screen.findByLabelText('编辑词条 夜幕'))
    change('词条内容', 'unsaved')
    change('搜索素材', '夜幕　ＭＯＯＮ sky')
    expect(field('编辑词条 夜幕')).toBeVisible()
    expect(screen.queryByLabelText('编辑词条 黄昏')).toBeNull()
    fireEvent.click(button('清空素材搜索'))
    expect(field('搜索素材')).toHaveFocus()
    expect(field('词条内容')).toHaveValue('unsaved')
    expect(field('编辑词条 黄昏')).toBeVisible()
  })

  it('accepts separate wildcard entries as search terms and exposes all of them without editing', async () => {
    const client = createPreviewIpc()
    await client.upsertWildcard({ id: '', name: 'sky', entries: ['day', 'dusk', 'night', 'dawn'] })
    render(<Panel client={client} />)
    fireEvent.click(tab('通配符'))
    await screen.findByLabelText('编辑通配符 sky')
    change('搜索素材', 'DAY dawn')
    fireEvent.click(button('展开全文 · 通配符 sky'))
    expect(screen.getByRole('listitem')).toHaveTextContent('dawn')
    expect(button('收起 · 通配符 sky')).toHaveAttribute('aria-expanded', 'true')
    expect(field('通配符名称')).toHaveValue('')
  })

  it('rejects invalid wildcard names locally and does not save during IME composition', async () => {
    const client = createPreviewIpc()
    const save = vi.spyOn(client, 'upsertWildcard')
    render(<Panel client={client} />)
    fireEvent.click(tab('通配符'))
    change('通配符名称', 'a__b')
    change('通配符候选项', 'rise\nshine')
    expect(button('新建通配符')).toBeDisabled()
    change('通配符名称', '__weather__')
    fireEvent.keyDown(field('通配符候选项'), { key: 'Enter', ctrlKey: true, isComposing: true })
    expect(save).not.toHaveBeenCalled()
    await act(async () => { fireEvent.keyDown(field('通配符候选项'), { key: 'Enter', ctrlKey: true }) })
    expect(save).toHaveBeenCalledTimes(1)
    expect(await client.listWildcards()).toMatchObject([{ name: 'weather', entries: ['rise', 'shine'] }])
  })

  it('saves a preset with Cmd+Enter and leaves ordinary newlines intact', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc()
    render(<Panel client={client} />)
    fireEvent.click(tab('画师串'))
    fireEvent.click(button('新建画师串'))
    await user.type(field('画师串名称'), '光')
    await user.type(field('画师串内容'), 'rim light{Enter}mist')
    await user.keyboard('{Meta>}{Enter}{/Meta}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(await client.listTextPresets()).toMatchObject([{ name: '光', prompt: 'rim light\nmist' }])
  })

  it('hides ineffective disclosures and cannot re-save an unchanged item via shortcut', async () => {
    const client = createPreviewIpc()
    await client.upsertSnippet({ id: '', name: '画幅', text: 'a\nb' })
    const save = vi.spyOn(client, 'upsertSnippet')
    render(<Panel client={client} />)
    fireEvent.click(await screen.findByLabelText('编辑词条 画幅'))
    expect(screen.queryByLabelText('展开全文 · 词条 画幅')).toBeNull()
    expect(button('保存词条修改')).toBeDisabled()
    await act(async () => { fireEvent.keyDown(field('词条内容'), { key: 'Enter', metaKey: true }) })
    expect(save).not.toHaveBeenCalled()
    change('词条内容', 'new text')
    expect(button('保存词条修改')).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: /编辑词条.*未保存/ }))
    expect(field('词条内容')).not.toBeVisible()
    fireEvent.click(field('编辑词条 画幅'))
    expect(field('词条内容')).toHaveValue('new text')
    expect(field('词条名称')).toHaveFocus()
  })

  it('keeps a focused editor visible when the initial library list arrives late', async () => {
    const client = createPreviewIpc()
    const existing = await client.upsertSnippet({ id: '', name: '霞光', text: 'pink sky' })
    let resolve!: (items: typeof existing[]) => void
    vi.spyOn(client, 'listSnippets').mockImplementation(() => new Promise((done) => { resolve = done }))
    render(<Panel client={client} />)
    await userEvent.setup().click(field('词条名称'))
    await act(async () => { resolve([existing]) })
    expect(field('编辑词条 霞光')).toBeVisible()
    expect(field('词条名称')).toBeVisible()
    expect(field('词条名称')).toHaveFocus()
  })

  it('explains duplicate names in Chinese and keeps the draft available for correction', async () => {
    const client = createPreviewIpc()
    await client.upsertSnippet({ id: '', name: '重复', text: 'existing' })
    render(<Panel client={client} />)
    await screen.findByLabelText('编辑词条 重复')
    fireEvent.click(button('添加词条'))
    change('词条名称', '重复')
    change('词条内容', 'draft')
    fireEvent.click(button('新建词条'))
    expect(await screen.findByRole('alert')).toHaveTextContent('同名素材')
    expect(field('词条内容')).toHaveValue('draft')
    change('词条名称', '新词')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(await client.listSnippets()).toHaveLength(1)
  })

  it('searches and previews saved outfit details and warns about active reference fees', async () => {
    const client = createPreviewIpc()
    const recipe = createDefaultRecipe()
    recipe.preciseReferences = [{
      imageBase64: 'AA==', kind: 'character', strength: 0.7, enabled: true, fidelity: 1, preferSameOutfit: false,
    }]
    await client.upsertCharacterCard(makeCharacterCard(recipe, '银发', {
      prompt: 'silver hair', uc: 'hat', position: null, enabled: true,
      outfit: { name: '风衣', prompt: 'long raincoat', negativePrompt: 'ribbon' },
    }, 'current'))
    render(<Panel client={client} />)
    fireEvent.click(tab('角色卡'))
    await screen.findByLabelText('编辑角色卡 银发')
    change('搜索素材', '银发 raincoat ribbon')
    expect(screen.getByText(/每个启用的精准参考/)).toHaveTextContent('+5 Anlas')
    fireEvent.click(button('展开全文 · 角色卡 银发'))
    expect(screen.getByRole('listitem')).toHaveTextContent('ribbon')
    expect(await client.listQueue()).toHaveLength(0)
  })
})
