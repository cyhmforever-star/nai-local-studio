import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import { applyImport } from '../lib/importRecipe'
import { createPreviewIpc } from '../lib/ipc'
import { applyTextPreset, newPreset } from '../lib/library'
import { createDefaultRecipe, expandXyRecipesLocal } from '../lib/recipe'

const group = { ...newPreset('prompt', 'lake, clouds', 'noise, rain'), name: '湖光', id: 'local-lake' }
const source = { id: group.id, name: group.name }
const active = () => within(screen.getByLabelText('当前使用'))
const click = (label: string) => fireEvent.click(screen.getByLabelText(label))
const positive = () => screen.getByLabelText('正向提示词 (Base Prompt)')
const negative = () => screen.getByLabelText('反向提示词 (Undesired Content)')
const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }))

describe('Applied prompt group', () => {
  afterEach(() => { vi.useRealTimers() })
  it('confirms removal of only the applied pair, including paused text, and keeps the library original', async () => {
    const client = createPreviewIpc()
    const enqueue = vi.spyOn(client, 'enqueueGeneration')
    const saved = await client.upsertTextPreset({ ...group, id: '' })
    await client.upsertSnippet({ id: 'morning', name: '晨曦', text: 'dawn' })
    render(<App client={client} />)
    fireEvent.click(await screen.findByText('挂载至配方'))
    fireEvent.click(screen.getByText('添加角色'))
    fireEvent.change(screen.getByLabelText('角色 #1 正向提示词'), { target: { value: 'traveler' } })
    fireEvent.change(screen.getByLabelText('随机种子 Seed'), { target: { value: '4242' } })
    tab('提示词组')
    click('应用提示词组 湖光')
    expect(screen.getByText('已载入')).toBeVisible()
    expect(positive()).toHaveValue(group.prompt)
    expect(negative()).toHaveValue(group.negativePrompt)
    click('编辑当前提示词组 湖光')
    expect(positive()).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Medium (14步极速)' }))
    click('移除当前提示词组 湖光')
    expect(screen.getByRole('dialog')).toHaveTextContent('Medium 暂停的反向词')
    fireEvent.click(within(screen.getByRole('dialog')).getByText('取消'))
    expect(positive()).toHaveValue(group.prompt)
    click('移除当前提示词组 湖光')
    fireEvent.click(within(screen.getByRole('dialog')).getByText('清空两栏'))
    expect(positive()).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: 'High (标准高精)' }))
    expect(negative()).toHaveValue('')
    expect(active().queryByText('湖光')).not.toBeInTheDocument()
    expect(active().getByText('晨曦')).toBeVisible()
    expect(active().getByText('traveler')).toBeVisible()
    expect(screen.getByLabelText('随机种子 Seed')).toHaveValue('4242')
    expect(await client.listTextPresets()).toEqual([saved])
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('tracks a copied group until a base field changes and never overwrites the original', async () => {
    const client = createPreviewIpc()
    const saved = await client.upsertTextPreset({ ...group, id: '' })
    await client.upsertTextPreset({ ...group, id: '', name: '仅反向', prompt: '' })
    render(<App client={client} />)
    fireEvent.click(await screen.findByRole('tab', { name: '提示词组' }))
    fireEvent.click(await screen.findByLabelText('应用提示词组 湖光'))
    fireEvent.click(screen.getByText('添加角色'))
    fireEvent.change(screen.getByLabelText('角色 #1 正向提示词'), { target: { value: 'skater' } })
    expect(active().getByText('湖光')).toBeVisible()
    click('移除正向提示词标签 clouds')
    expect(positive()).toHaveValue('lake')
    expect(active().queryByText('湖光')).not.toBeInTheDocument()
    expect(screen.queryByText('已载入')).not.toBeInTheDocument()
    click('应用提示词组 仅反向')
    fireEvent.click(within(screen.getByRole('dialog')).getByText('确认替换'))
    click('编辑当前提示词组 仅反向')
    expect(negative()).toHaveFocus()
    fireEvent.change(negative(), { target: { value: 'smoke' } })
    expect(active().queryByText('仅反向')).not.toBeInTheDocument()
    expect(await client.listTextPresets()).toContainEqual(saved)
  })

  it('ties the source to the base text during partial imports, additions and XY expansion', () => {
    const recipe = applyTextPreset(createDefaultRecipe(), group)
    const imported = { ...createDefaultRecipe(), prompt: 'new' }
    expect(applyImport(recipe, imported, { settings: true }).promptGroup).toEqual(source)
    expect(applyImport(recipe, imported, { prompts: true }).promptGroup).toBeUndefined()
    expect(applyImport(recipe, imported, { prompts: false }, imported).promptGroup).toEqual(source)
    expect(applyTextPreset(recipe, newPreset('artist', 'ink')).promptGroup).toBeUndefined()
    const [mounted, literal] = expandXyRecipesLocal({
      recipe, x: { parameter: 'snippet', values: ['id:sky', 'text:sky'] }, y: null,
    }, [{ id: 'sky', name: '天空', text: 'blue sky' }])
    expect(mounted.promptGroup).toEqual(source)
    expect(literal.promptGroup).toBeUndefined()
    expect(recipe.promptGroup).toEqual(source)
  })

  it('restores the local snapshot without copying provenance into resolved prompts or taking it from an external image', async () => {
    vi.useFakeTimers()
    const client = createPreviewIpc()
    const saved = await client.upsertTextPreset({ ...group, id: '' })
    const recipe = applyTextPreset(createDefaultRecipe(), saved)
    const cost = await client.estimateCost(recipe)
    await client.enqueueGeneration(recipe, 1, cost.allowPaidSpendToken)
    await vi.runAllTimersAsync()
    await client.deleteTextPreset(saved.id)
    const [entry] = await client.listArchivedImages()
    expect(entry.resolved).not.toHaveProperty('promptGroup')
    expect((await client.getArchivedRecipe(entry.id)).promptGroup).toEqual({ id: saved.id, name: group.name })
    const comment = { prompt: 'snow', promptGroup: { id: group.id, name: 'forged' } }
    const external = await client.reverseImportImage(btoa(JSON.stringify({ Comment: JSON.stringify(comment) })))
    expect(external.recipe.promptGroup).toBeUndefined()
  })
})
