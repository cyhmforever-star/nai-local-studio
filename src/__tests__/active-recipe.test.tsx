import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import App from '../App'
import { createPreviewIpc, PREVIEW_PNG_BASE64 } from '../lib/ipc'
import type { CharacterCard } from '../types/domain'

const card: CharacterCard = {
  id: 'violet', name: '紫罗兰',
  character: { prompt: 'silver hair', uc: '', enabled: true, position: { x: 0.3, y: 0.5 } },
  preciseReferences: [], vibes: [],
}

const active = () => within(screen.getByLabelText('当前使用'))
const stage = () => within(screen.getByLabelText('多角色空间提示词与 2D 舞台'))
const edit = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })

describe('Active recipe', () => {
  it('opens the mounted editor across tabs, protects a dirty draft and detaches without deleting the original', async () => {
    const client = createPreviewIpc()
    await client.upsertSnippet({ id: 'rim', name: '轮廓', text: 'rim light' })
    const enqueue = vi.spyOn(client, 'enqueueGeneration')
    render(<App client={client} />)
    fireEvent.click(await screen.findByText('挂载至配方'))
    edit('词条名称', '在写的草稿')
    fireEvent.click(screen.getByRole('tab', { name: '角色卡' }))
    fireEvent.click(active().getByLabelText('编辑挂载词条 轮廓'))
    fireEvent.click(within(screen.getByRole('dialog')).getByText('取消'))
    fireEvent.click(screen.getByRole('tab', { name: '词条库' }))
    expect(screen.getByLabelText('词条名称')).toHaveValue('在写的草稿')
    fireEvent.click(screen.getByRole('tab', { name: '角色卡' }))
    fireEvent.click(active().getByLabelText('编辑挂载词条 轮廓'))
    fireEvent.click(within(screen.getByRole('dialog')).getByText('放弃草稿并编辑'))
    expect(screen.getByLabelText('词条名称')).toHaveFocus()
    expect(screen.getByLabelText('词条内容')).toHaveValue('rim light')
    edit('词条名称', '轮廓光')
    await act(async () => { fireEvent.click(screen.getByText('保存词条修改')) })
    expect(active().getByLabelText('编辑挂载词条 轮廓光')).toBeVisible()
    fireEvent.click(active().getByLabelText('卸载词条 #1 轮廓光'))
    expect(screen.queryByLabelText('当前使用')).not.toBeInTheDocument()
    expect(await client.listSnippets()).toEqual([{ id: 'rim', name: '轮廓光', text: 'rim light' }])
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('preserves the cursor, placement and card draft when removing another copy of the same card', async () => {
    const client = createPreviewIpc()
    const linked = await client.upsertCharacterCard({
      ...card,
      preciseReferences: [{
        imageBase64: PREVIEW_PNG_BASE64, kind: 'character', strength: 0.6, fidelity: 0.5,
        preferSameOutfit: false, enabled: true,
      }],
    })
    await client.upsertSnippet({ id: 'rim', name: '轮廓', text: 'rim light' })
    render(<App client={client} />)
    fireEvent.click(await screen.findByRole('tab', { name: '角色卡' }))
    const load = await screen.findByText('载入角色')
    fireEvent.click(load)
    fireEvent.click(load)
    expect(stage().getByLabelText('角色 #2 来源')).toHaveTextContent('紫罗兰')
    fireEvent.click(active().getByLabelText('编辑当前角色 #2 紫罗兰'))
    const editor = stage().getByLabelText('角色 #2 正向提示词')
    expect(editor).toHaveFocus()
    edit('角色 #2 正向提示词', 'violet')
    edit('角色 #2 X 坐标', '0.7')
    fireEvent.click(stage().getAllByText('存为角色卡')[1])
    edit('角色 #2 角色卡名称', '保留草稿')
    fireEvent.click(active().getByLabelText('从配方移除角色 #1'))
    expect(stage().getByLabelText('角色 #1 正向提示词')).toBe(editor)
    expect(stage().getByLabelText('角色 #1 X 坐标')).toHaveValue(0.7)
    expect(stage().getByLabelText('角色 #1 角色卡名称')).toHaveValue('保留草稿')
    fireEvent.click(screen.getByRole('tab', { name: '词条库' }))
    fireEvent.click(screen.getByText('插入提示词'))
    expect(editor).toHaveValue('violet, rim light, ')
    expect(await client.listCharacterCards()).toEqual([linked])
    fireEvent.click(active().getByLabelText('从配方移除角色 #1'))
    expect(stage().queryByText('确认保存角色卡')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('当前角色')).not.toBeInTheDocument()
    expect(screen.getByLabelText('启用精准参考 1')).toBeChecked()
    expect(screen.queryByLabelText('启用精准参考 2')).not.toBeInTheDocument()
    expect(await client.listCharacterCards()).toEqual([linked])
  })

  it('keeps disabled card provenance after library changes and falls back to editable text for manual rows', async () => {
    const client = createPreviewIpc()
    await client.upsertCharacterCard(card)
    render(<App client={client} />)
    fireEvent.click(await screen.findByRole('tab', { name: '角色卡' }))
    fireEvent.click(await screen.findByText('载入角色'))
    fireEvent.click(screen.getByLabelText('编辑角色卡 紫罗兰'))
    edit('角色卡名称', '新的名字')
    await act(async () => { fireEvent.click(screen.getByText('更新角色卡')) })
    fireEvent.click(screen.getByLabelText('删除角色卡 新的名字'))
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByText('确认删除')) })
    expect(await client.listCharacterCards()).toHaveLength(0)
    fireEvent.click(stage().getByLabelText('启用角色 #1'))
    expect(active().getByText('停用')).toBeVisible()
    fireEvent.click(active().getByLabelText('编辑当前角色 #1 紫罗兰（停用）'))
    expect(stage().getByLabelText('角色 #1 正向提示词')).toHaveFocus()
    expect(stage().getByLabelText('角色 #1 来源')).toHaveTextContent('紫罗兰')
    const add = stage().getByText('添加角色')
    for (let i = 0; i < 3; i++) fireEvent.click(add)
    edit('角色 #4 正向提示词', 'yellow hair')
    fireEvent.click(active().getByText('另有 1 项'))
    fireEvent.click(active().getByLabelText('编辑当前角色 #4 yellow hair'))
    expect(stage().getByLabelText('角色 #4 正向提示词')).toHaveFocus()
    edit('定位角色编辑器', 'active-recipe-heading')
    expect(active().getByRole('heading', { name: '当前使用' })).toHaveFocus()
    fireEvent.click(active().getByLabelText('从配方移除角色 #4'))
    expect(active().queryByText('收起列表')).not.toBeInTheDocument()
  })
})
