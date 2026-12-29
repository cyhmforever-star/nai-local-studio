import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import App from '../App'
import { LibraryPromptField } from '../components/PromptTags'
import { createPreviewIpc } from '../lib/ipc'
import type { TagWeightAdjustment } from '../types/domain'

const base = '正向提示词 (Base Prompt)'
const negative = '反向提示词 (Undesired Content)'
const field = (name: string) => screen.getByLabelText(name) as HTMLTextAreaElement
const change = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } })
const click = (label: string) => fireEvent.click(screen.getByLabelText(label))

function expectSelected(input: HTMLTextAreaElement, text: string) {
  expect(input).toHaveFocus()
  expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe(text)
}

describe('Editing the authored prompt through compact tags', () => {
  it('edits only the selected occurrence, and keeps the exact remaining prompt after removal', async () => {
    const user = userEvent.setup()
    render(<App client={createPreviewIpc()} />)
    const input = await screen.findByLabelText(base) as HTMLTextAreaElement
    change(input, '  🌊，1.2::mist, A320::, 🌊,  sky, moon  ')
    expect(screen.queryByLabelText('编辑正向提示词标签 moon')).toBeNull()
    click('展开正向提示词其余 2 个标签')
    click('编辑正向提示词标签 moon')
    expectSelected(input, 'moon')
    click('收起正向提示词标签')
    await user.click(screen.getAllByLabelText('编辑正向提示词标签 🌊')[1])
    expectSelected(input, '🌊')
    expect(input.selectionStart).toBe(input.value.lastIndexOf('🌊'))
    await user.keyboard('sea')
    expect(input).toHaveValue('  🌊，1.2::mist, A320::, sea,  sky, moon  ')
    click('移除正向提示词标签 1.2::mist, A320::')
    expect(input).toHaveValue('  🌊，sea,  sky, moon  ')
  })

  it('keeps character and base edits separate, and pauses both UC tag controls on Medium', async () => {
    render(<App client={createPreviewIpc()} />)
    fireEvent.click(await screen.findByText('添加角色', { selector: 'button' }))
    const character = field('角色 #1 正向提示词')
    const uc = '角色 #1 反向词 (UC)'
    change(field(base), 'mist, sky')
    change(character, 'mist, coat')
    change(field(negative), 'fog, noise')
    change(field(uc), 'fog, rain')
    click('编辑#1 正向提示词标签 mist')
    expectSelected(character, 'mist')
    click('移除#1 正向提示词标签 mist')
    expect(character).toHaveValue('coat')
    expect(field(base)).toHaveValue('mist, sky')
    fireEvent.click(screen.getByText('Medium (14步极速)'))
    expect(field(negative)).toBeDisabled()
    expect(screen.queryByLabelText('移除反向提示词标签 fog')).toBeNull()
    expect(screen.queryByLabelText('编辑#1 反向词标签 fog')).toBeNull()
    expect(screen.queryByLabelText(uc)).toBeNull()
    fireEvent.click(screen.getByText('High (标准高精)'))
    click('移除#1 反向词标签 fog')
    expect(field(uc)).toHaveValue('rain')
    expect(field(negative)).toHaveValue('fog, noise')
    click('移除反向提示词标签 noise')
    expect(field(negative)).toHaveValue('fog')
    click('移除反向提示词标签 fog')
    expect(field(negative)).toHaveValue('')
    expect(field(negative)).toHaveFocus()
  })

  it('selects CRLF-backed content at DOM offsets and keeps changes local to the unsaved library draft', async () => {
    const client = createPreviewIpc()
    const item = await client.upsertSnippet({ id: '', name: '晨光', text: '🌊,\r\n   {blue, green},\r\n  sunlight' })
    render(<App client={client} />)
    fireEvent.click(await screen.findByLabelText('编辑词条 晨光'))
    const draft = field('词条内容')
    change(field(base), '{blue, green}, sky')
    click('编辑词条内容标签 {blue, green}')
    expectSelected(draft, '{blue, green}')
    click('移除词条内容标签 {blue, green}')
    expect(draft).toHaveValue('🌊,\n  sunlight')
    expect(field(base)).toHaveValue('{blue, green}, sky')
    expect(await client.listSnippets()).toEqual([item])
  })

  it('edits only an entire wildcard candidate and preserves the other lines verbatim', () => {
    const onChange = vi.fn()
    const value = '🌊, mist\r\n    sky, 雾\r\n  sun, warm  '
    render(<LibraryPromptField caption="每行一项" label="通配符候选项" value={value} linesOnly rows={3} onChange={onChange} />)
    click('编辑通配符候选项 sky, 雾')
    expectSelected(field('通配符候选项'), 'sky, 雾')
    expect(onChange).not.toHaveBeenCalled()
    click('移除通配符候选项 sky, 雾')
    expect(onChange).toHaveBeenCalledExactlyOnceWith('🌊, mist\r\n  sun, warm  ')
  })

  it('maps tag selections back to Windows line endings for shortcuts and library insertion', async () => {
    const client = createPreviewIpc()
    const weight = vi.spyOn(client, 'adjustTagWeight')
    const prompt = 'ice,\r\n🌊,\r\nmoon, stars'
    await client.upsertTextPreset({ id: '', kind: 'prompt', name: '夜空', prompt, negativePrompt: '' })
    await client.upsertSnippet({ id: '', name: '晨曦', text: 'dawn' })
    render(<App client={client} />)
    fireEvent.click(await screen.findByRole('tab', { name: '提示词组' }))
    fireEvent.click(await screen.findByLabelText('应用提示词组 夜空'))
    click('编辑正向提示词标签 moon')
    const input = field(base)
    expectSelected(input, 'moon')
    const start = prompt.indexOf('moon')
    await act(async () => { fireEvent.keyDown(input, { key: 'ArrowUp', ctrlKey: true }) })
    expect(weight).toHaveBeenCalledWith(prompt, start, start + 4, .1)
    expectSelected(input, '1.1::moon::')
    fireEvent.click(screen.getByRole('tab', { name: '词条库' }))
    fireEvent.click(screen.getByText('插入提示词'))
    expect(input).toHaveValue('ice,\n🌊,\ndawn, stars')
    expect(input.selectionStart).toBe(input.value.indexOf('dawn') + 4)
  })

  it('lets the IME finish and ignores a late weight reply for a removed tag', async () => {
    const client = createPreviewIpc()
    let resolveWeight!: (reply: TagWeightAdjustment) => void
    const adjust = vi.spyOn(client, 'adjustTagWeight').mockReturnValue(new Promise(resolve => { resolveWeight = resolve }))
    render(<App client={client} />)
    const input = await screen.findByLabelText(base) as HTMLTextAreaElement
    change(input, 'sky, mist')
    click('编辑正向提示词标签 mist')
    fireEvent.compositionStart(input)
    change(input, 'sky, wu')
    fireEvent.keyDown(input, { key: 'ArrowUp', ctrlKey: true })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(input).toHaveValue('sky, wu')
    expect(adjust).not.toHaveBeenCalled()
    change(input, 'sky, 雾')
    fireEvent.compositionEnd(input)
    click('编辑正向提示词标签 雾')
    expectSelected(input, '雾')
    fireEvent.keyDown(input, { key: 'ArrowUp', ctrlKey: true })
    expect(adjust).toHaveBeenCalledTimes(1)
    click('移除正向提示词标签 1.1::雾::')
    await act(async () => resolveWeight({ prompt: 'older prompt', selectionStart: 0, selectionEnd: 1 }))
    expect(input).toHaveValue('sky')
  })
})
