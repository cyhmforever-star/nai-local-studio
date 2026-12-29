import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PresetEditor } from '../components/LibraryDialog'
import { LibraryPanel } from '../components/LibraryPanel'
import { createPreviewIpc, createStudioIpc, type StudioIpc } from '../lib/ipc'
import { makeCharacterCard, newPreset } from '../lib/library'
import { createDefaultRecipe } from '../lib/recipe'
import { useLibrary } from '../lib/useLibrary'
import type { CharacterCard, Snippet, TextPreset, Wildcard } from '../types/domain'

// Exercise the same editor through both transports. The mocked desktop commands
// use the page-local store and never access a live Tauri window or database.
function desktop(store: StudioIpc) {
  mockIPC((command, args) => {
    switch (command) {
      case 'list_snippets': return store.listSnippets()
      case 'list_character_cards': return store.listCharacterCards()
      case 'list_wildcards': return store.listWildcards()
      case 'list_text_presets': return store.listTextPresets()
      case 'upsert_snippet': return store.upsertSnippet((args as { snippet: Snippet }).snippet)
      case 'upsert_character_card': return store.upsertCharacterCard((args as { card: CharacterCard }).card)
      case 'upsert_wildcard': return store.upsertWildcard((args as { wildcard: Wildcard }).wildcard)
      case 'upsert_text_preset': return store.upsertTextPreset((args as { preset: TextPreset }).preset)
      default: throw new Error('Unexpected IPC: ' + command)
    }
  })
  return createStudioIpc()
}

const recipe = { ...createDefaultRecipe(), snippetIds: ['first', 'middle'] }
const names = ['first', 'middle', 'third']
const weighted = '1.2::lake, rain::'
const prompt = 'mist, ' + weighted
const tab = (name: string) => screen.getByRole('tab', { name })
const button = (name: string) => screen.getByRole('button', { name })
const field = (label: string) => screen.getByLabelText(label)
const change = (label: string, value: string) => fireEvent.change(field(label), { target: { value } })

function Panel({ client }: { client: StudioIpc }) {
  const library = useLibrary(client, vi.fn())
  return (
    <>
      <LibraryPanel recipe={recipe} library={library} onToggleSnippetId={vi.fn()} onInsertPromptToken={vi.fn()}
        onApplyPreset={vi.fn()} onApplyCharacterCard={vi.fn()} />
      {library.draft && <PresetEditor initial={library.draft} library={library} />}
      {recipe.snippetIds.map(id => (
        <button key={id} onClick={() => library.requestSnippet(id)}>快捷编辑 {id}</button>
      ))}
      <textarea aria-label="右栏" />
    </>
  )
}

async function setup(mode: string) {
  const store = createPreviewIpc()
  for (const name of names) {
    await store.upsertSnippet({ id: name, name, text: prompt })
    await store.upsertCharacterCard(makeCharacterCard(recipe, name, {
      enabled: true, prompt, uc: 'ribbon', position: null,
    }, 'none'))
    await store.upsertWildcard({ id: name, name, entries: ['mist', weighted] })
    for (const kind of ['artist', 'outfit', 'prompt'] as const) {
      await store.upsertTextPreset({ ...newPreset(kind, prompt), name })
    }
  }
  const client = mode === 'desktop' ? desktop(store) : store
  expect(client.preview).toBe(mode === 'preview')
  render(<Panel client={client} />)
  await screen.findByLabelText('编辑词条 middle')
  return store
}

afterEach(() => clearMocks())

describe.each(['desktop', 'preview'])('Library save position via %s IPC', mode => {
  it.each([
    ['词条库', '词条', '保存词条修改', '词条内容'],
    ['角色卡', '角色卡', '更新角色卡', '角色卡正向词'],
    ['通配符', '通配符', '更新通配符', '通配符候选项'],
    ['提示词组', '提示词组', '更新提示词组', '提示词组正向词'],
    ['画师串', '画师串', '更新画师串', '画师串内容'],
    ['衣橱', '穿搭', '更新穿搭', '穿搭正向词'],
  ])('retains the middle %s row and focus after renaming and removing a tag', async (category, type, save, content) => {
    await setup(mode)
    fireEvent.click(tab(category))
    const before = screen.getAllByRole('listitem')
    fireEvent.click(within(before[1]).getByLabelText(`编辑${type} middle`))
    const inline = ['词条', '角色卡', '通配符'].includes(type)
    const editor = inline ? before[1] : screen.getByRole('dialog')
    expect(within(editor).getByLabelText(type + '名称')).toHaveFocus()
    const tag = type === '通配符' ? content : content + '标签'
    fireEvent.click(within(editor).getByRole('button', { name: `移除${tag} mist` }))
    expect(field(content)).toHaveValue(weighted)
    change(type + '名称', 'zzz')
    await act(async () => { fireEvent.click(within(editor).getByRole('button', { name: save })) })
    expect(screen.queryByRole('dialog')).toBeNull()
    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(3)
    expect(within(rows[0]).getByLabelText(`编辑${type} first`)).toBeVisible()
    expect(within(rows[2]).getByLabelText(`编辑${type} third`)).toBeVisible()
    const edit = within(rows[1]).getByLabelText(`编辑${type} zzz`)
    expect(edit).toHaveFocus()
    fireEvent.click(edit)
    expect(field(content)).toHaveValue(weighted)
  })

  it('keeps a renamed result visible under the old query until the next search', async () => {
    await setup(mode)
    change('搜索素材', 'middle')
    fireEvent.click(field('编辑词条 middle'))
    change('词条名称', 'sunset')
    await act(async () => { fireEvent.keyDown(field('词条内容'), { key: 'Enter', ctrlKey: true }) })
    expect(field('搜索素材')).toHaveValue('middle')
    expect(field('编辑词条 sunset')).toHaveFocus()
    expect(screen.getByText('匹配 0 / 3 项')).toBeVisible()
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    change('搜索素材', 'third')
    expect(screen.queryByLabelText('编辑词条 sunset')).toBeNull()
    expect(field('编辑词条 third')).toBeVisible()
    fireEvent.click(button('快捷编辑 middle'))
    expect(field('词条名称')).toHaveFocus()
    expect(field('词条名称')).toHaveValue('sunset')
  })

  it('reveals a newly created preset alongside existing matches without clearing the filter', async () => {
    const store = await setup(mode)
    fireEvent.click(tab('提示词组'))
    change('搜索素材', 'middle')
    fireEvent.click(button('新建提示词组'))
    change('提示词组名称', 'clouds')
    change('提示词组正向词', weighted)
    await act(async () => { fireEvent.click(button('保存提示词组')) })
    expect(field('搜索素材')).toHaveValue('middle')
    expect(screen.getByText('匹配 1 / 4 项')).toBeVisible()
    expect(field('编辑提示词组 middle')).toBeVisible()
    expect(field('编辑提示词组 clouds')).toHaveFocus()
    expect(await store.listTextPresets()).toContainEqual(expect.objectContaining({
      name: 'clouds', kind: 'prompt', prompt: weighted,
    }))
  })

  it('keeps an unsaved draft through shortcut requests, a rejected update and an explicit retry', async () => {
    const store = await setup(mode)
    const save = vi.spyOn(store, 'upsertSnippet').mockRejectedValueOnce({ code: 'Database' })
    fireEvent.click(field('编辑词条 middle'))
    change('词条内容', 'new rain')
    fireEvent.click(tab('角色卡'))
    fireEvent.click(button('快捷编辑 first'))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }))
    expect(tab('角色卡')).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(button('快捷编辑 middle'))
    expect(field('词条名称')).toHaveFocus()
    expect(field('词条内容')).toHaveValue('new rain')
    await act(async () => { fireEvent.click(button('保存词条修改')) })
    expect(within(screen.getAllByRole('listitem')[1]).getByRole('alert')).toHaveTextContent('磁盘')
    expect(field('词条内容')).toHaveValue('new rain')
    await act(async () => { fireEvent.click(button('保存词条修改')) })
    expect(save).toHaveBeenCalledTimes(2)
    expect(save).toHaveBeenLastCalledWith({ id: 'middle', name: 'middle', text: 'new rain' })
    expect(within(screen.getAllByRole('listitem')[1]).getByLabelText('编辑词条 middle')).toHaveFocus()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('does not hijack a newer search or steal focus when a save completes late', async () => {
    const store = await setup(mode)
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const upsert = store.upsertSnippet
    vi.spyOn(store, 'upsertSnippet').mockImplementationOnce(async item => { await pending; return upsert(item) })
    fireEvent.click(field('编辑词条 middle'))
    change('词条名称', 'sunset')
    fireEvent.click(button('保存词条修改'))
    expect(button('保存词条修改')).toBeDisabled()
    field('搜索素材').focus()
    change('搜索素材', 'first')
    await act(async () => { finish() })
    expect(field('搜索素材')).toHaveFocus()
    expect(field('搜索素材')).toHaveValue('first')
    expect(screen.queryByLabelText('编辑词条 sunset')).toBeNull()
    change('搜索素材', '')
    expect(within(screen.getAllByRole('listitem')[1]).getByLabelText('编辑词条 sunset')).toBeVisible()
  })

  it('leaves a new typing target alone while the pending edit finishes in place', async () => {
    const store = await setup(mode)
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const upsert = store.upsertSnippet
    vi.spyOn(store, 'upsertSnippet').mockImplementationOnce(async item => { await pending; return upsert(item) })
    fireEvent.click(field('编辑词条 middle'))
    change('词条名称', 'sunset')
    fireEvent.click(button('保存词条修改'))
    field('右栏').focus()
    change('右栏', 'new prompt')
    await act(async () => { finish() })
    expect(field('右栏')).toHaveFocus()
    expect(field('右栏')).toHaveValue('new prompt')
    expect(within(screen.getAllByRole('listitem')[1]).getByLabelText('编辑词条 sunset')).toBeVisible()
    expect((await store.listSnippets()).map(s => s.name)).toEqual(['first', 'sunset', 'third'])
  })
})
