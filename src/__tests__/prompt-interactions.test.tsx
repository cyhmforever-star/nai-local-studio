import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import App from '../App'
import { PromptEditor } from '../components/PromptEditor'
import { createPreviewIpc, type StudioIpc } from '../lib/ipc'
import type { TagSuggestion, TagWeightAdjustment } from '../types/domain'

function Editor({ client }: { client: StudioIpc }) {
  const [text, setText] = useState('')
  return (
    <PromptEditor
      id="test-prompt" label="标签" model="nai-diffusion-5-full" furryMode={false}
      value={text} onChange={setText} client={client}
    />
  )
}

const white = { tag: 'white_hair', aliases: ['白发'], count: 1200, confidence: 1 }
const blue = { tag: 'blue_hair', aliases: ['蓝发'], count: 1100, confidence: 1 }
const change = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } })

describe('Prompt interactions', () => {
  it('discards an old completion immediately and honours Escape while the next lookup is pending', async () => {
    const client = createPreviewIpc()
    let resolveNext!: (items: TagSuggestion[]) => void
    const suggest = vi.spyOn(client, 'suggestTags').mockResolvedValueOnce([white])
      .mockReturnValueOnce(new Promise((resolve) => { resolveNext = resolve }))
    render(<Editor client={client} />)
    const field = screen.getByLabelText('标签')
    field.focus()
    change(field, '白发')
    await screen.findByRole('option')
    change(field, '蓝发')
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(field).toHaveValue('蓝发')
    expect(screen.queryByRole('option')).toBeNull()
    await waitFor(() => expect(suggest).toHaveBeenCalledTimes(2))
    fireEvent.keyDown(field, { key: 'Escape' })
    await act(async () => resolveNext([blue]))
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('respects IME composition and exposes keyboard selection without moving text focus', async () => {
    const client = createPreviewIpc()
    const suggest = vi.spyOn(client, 'suggestTags').mockResolvedValue([white, blue])
    render(<Editor client={client} />)
    const field = screen.getByLabelText('标签')
    field.focus()
    change(field, '白发')
    await screen.findByRole('listbox')
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true })
    expect(field).toHaveValue('白发')
    fireEvent.compositionStart(field)
    change(field, '白发l')
    expect(screen.queryByRole('listbox')).toBeNull()
    fireEvent.keyDown(field, { key: 'ArrowUp', ctrlKey: true })
    expect(field).toHaveValue('白发l')
    change(field, '白发蓝')
    fireEvent.compositionEnd(field)
    const list = await screen.findByRole('listbox')
    expect(suggest.mock.calls.at(-1)?.[0]).toBe('白发蓝')
    expect(field).toHaveAttribute('aria-controls', list.id)
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    expect(field).toHaveFocus()
    expect(field).toHaveAttribute('aria-activedescendant', screen.getAllByRole('option')[1].id)
    fireEvent.keyDown(field, { key: 'Tab' })
    expect(field).toHaveValue('blue_hair, ')
    expect(field).not.toHaveAttribute('aria-activedescendant')
  })

  it('does not accept suggestions at a different caret or overwrite a later edit with a slow weight reply', async () => {
    const client = createPreviewIpc()
    let resolveWeight!: (reply: TagWeightAdjustment) => void
    vi.spyOn(client, 'suggestTags').mockResolvedValue([white])
    vi.spyOn(client, 'adjustTagWeight').mockReturnValue(new Promise((resolve) => { resolveWeight = resolve }))
    render(<Editor client={client} />)
    const field = screen.getByLabelText('标签') as HTMLTextAreaElement
    field.focus()
    change(field, 'sky, 白发')
    await screen.findByRole('option')
    field.setSelectionRange(2, 2)
    fireEvent.select(field)
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(field).toHaveValue('sky, 白发')
    fireEvent.keyDown(field, { key: 'ArrowUp', ctrlKey: true })
    const weighted = '1.1::sky::, 白发'
    expect(field).toHaveValue(weighted)
    change(field, weighted + '!')
    change(field, weighted)
    await act(async () => resolveWeight({ prompt: 'old response', selectionStart: 0, selectionEnd: 1 }))
    expect(field).toHaveValue(weighted)
  })

  it('switches the two inspector tabs with arrow keys and keeps the written prompts', async () => {
    render(<App client={createPreviewIpc()} />)
    const promptTab = await screen.findByRole('tab', { name: /提示词与多角色/ })
    const queueTab = screen.getByRole('tab', { name: /生成队列/ })
    const label = '正向提示词 (Base Prompt)'
    change(screen.getByLabelText(label), 'evening, sky')
    promptTab.focus()
    fireEvent.keyDown(promptTab, { key: 'ArrowRight' })
    expect(queueTab).toHaveFocus()
    expect(queueTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel', { name: /生成队列/ })).toBeVisible()
    fireEvent.keyDown(queueTab, { key: 'Home' })
    expect(promptTab).toHaveFocus()
    expect(screen.getByLabelText(label)).toHaveValue('evening, sky')
  })

  it('enables explicit positioning and lets keyboard users nudge the selected pin', async () => {
    render(<App client={createPreviewIpc()} />)
    fireEvent.click(await screen.findByRole('button', { name: '添加角色' }))
    const toggle = screen.getByLabelText('指定角色位置')
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: '改为 AI 排布' }))
    fireEvent.click(screen.getByRole('button', { name: '指定坐标' }))
    expect(toggle).toBeChecked()
    const pin = screen.getByLabelText('角色标记 #1')
    fireEvent.keyDown(pin, { key: 'ArrowRight' })
    expect(screen.getByLabelText('角色 #1 X 坐标')).toHaveValue(0.51)
    fireEvent.click(screen.getByRole('button', { name: /V4\.5 Full/ }))
    fireEvent.keyDown(pin, { key: 'ArrowUp' })
    expect(screen.getByLabelText('角色 #1 Y 坐标')).toHaveValue(0.3)
  })

  it('targets an enabled character after a model cap change, and moves within a single grid tab stop', async () => {
    render(<App client={createPreviewIpc()} />)
    const add = await screen.findByRole('button', { name: '添加角色' })
    for (let i = 0; i < 7; i++) fireEvent.click(add)
    fireEvent.click(screen.getByRole('button', { name: /V4\.5 Full/ }))
    expect(screen.getByLabelText('启用角色 #7')).not.toBeChecked()
    expect(screen.getByLabelText('角色标记 #1')).toHaveAttribute('aria-pressed', 'true')
    const grid = screen.getByLabelText('V4.5 5×5 坐标网格')
    expect(grid.querySelectorAll('[tabindex="0"]')).toHaveLength(1)
    const center = screen.getByLabelText('网格 C3')
    center.focus()
    fireEvent.keyDown(center, { key: 'ArrowRight' })
    expect(screen.getByLabelText('网格 D3')).toHaveFocus()
    expect(screen.getByLabelText('角色 #1 X 坐标')).toHaveValue(0.7)
    expect(grid.querySelectorAll('[tabindex="0"]')).toHaveLength(1)
  })

  it('jumps between character drafts and keeps pointer drags bound to the initiating pointer', async () => {
    render(<App client={createPreviewIpc()} />)
    const add = await screen.findByRole('button', { name: '添加角色' })
    fireEvent.click(add)
    fireEvent.click(add)
    const jump = screen.getByLabelText('定位角色编辑器')
    change(jump, 'char-prompt-0')
    expect(screen.getByLabelText('角色 #1 正向提示词')).toHaveFocus()
    change(jump, 'char-prompt-1')
    expect(screen.getByLabelText('角色 #2 正向提示词')).toHaveFocus()
    const pin = screen.getByLabelText('角色标记 #2')
    const board = screen.getByTestId('character-2d-stage')
    const x = screen.getByLabelText('角色 #2 X 坐标')
    fireEvent.pointerDown(pin, { pointerId: 13 })
    fireEvent.pointerMove(board, { clientX: 175, clientY: 100, pointerId: 14 })
    expect(x).toHaveValue(0.3)
    fireEvent.pointerMove(board, { clientX: 175, clientY: 100, pointerId: 13 })
    expect(x).toHaveValue(0.7)
    fireEvent.pointerCancel(document.body, { pointerId: 13 })
    fireEvent.pointerMove(board, { clientX: 150, clientY: 100, pointerId: 13 })
    expect(x).toHaveValue(0.7)
  })
})
