import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import App from '../App'
import { createPreviewIpc } from '../lib/ipc'
import { createDefaultRecipe, estimateCostLocal } from '../lib/recipe'
import type { AccountState, ArchiveEntry, GenerationRecipe } from '../types/domain'

const account: AccountState = {
  tier: 3, isOpus: true, active: true, expiresAt: 4_102_444_800, accountType: 0,
  fixedTrainingStepsLeft: 85, purchasedTrainingSteps: 0, anlasBalance: 85,
  perks: { maxPriorityActions: null, startPriority: null, contextTokens: null,
    unlimitedMaxPriority: null, moduleTrainingSteps: null },
  usageBattery: { percent: 85, available: true, purchasedPercent: 0, timeUntilNextPercent: 30,
    remaining: null, capacity: null },
}
const data = (name: string) => `data:image/png;base64,${btoa(name)}`
const button = (name: string) => screen.getByRole('button', { name })
const thumbnail = () => screen.getByAltText('Img2Img 底图预览')
const bar = () => screen.getByRole('region', { name: '当前重绘底图' })
const submit = () => button('生成 / 加入队列')
const upload = (label: string, name: string) => fireEvent.change(screen.getByLabelText(label), {
  target: { files: [new File([name], name + '.png', { type: 'image/png' })] },
})
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })

function archived(id: string, seed: number, overrides: Partial<GenerationRecipe> = {}): ArchiveEntry {
  const recipe = { ...createDefaultRecipe(), seed, prompt: 'archive ' + id, ...overrides }
  return { id, seed, model: recipe.model, recipe, modelHash: null, path: id + '.png', width: recipe.width,
    height: recipe.height, tags: [], starred: false, createdAt: 1,
    resolved: { prompt: recipe.prompt, seed, negativePrompt: '', characters: [] } }
}
function fixtures(rows: ArchiveEntry[] = []) {
  const client = createPreviewIpc(account)
  vi.spyOn(client, 'listArchivedImages').mockResolvedValue(rows)
  vi.spyOn(client, 'readArchiveThumbnail').mockImplementation(async (id) => data('small-' + id))
  vi.spyOn(client, 'readArchivedImageDataUrl').mockImplementation(async (id) => data(id))
  render(<App client={client} />)
  return client
}

describe('Visible and reversible Img2Img source', () => {
  it('budgets redraw at the specified strength even on Opus with an available battery', async () => {
    const image = { imageBase64: data('source'), strength: 0.5, noise: 0 }
    for (const [model, amount] of [
      ['nai-diffusion-4-5-full', 10], ['nai-diffusion-5-full', 15], ['nai-diffusion-5-full-medium', 8],
    ] as const) {
      const recipe = { ...createDefaultRecipe(model), steps: 28, img2img: image }
      expect(estimateCostLocal(recipe, account).totalAnlas).toBe(amount)
      const client = createPreviewIpc(account)
      await expect(client.enqueueGeneration(recipe, 1)).rejects.toMatchObject({
        code: 'GuardrailConfirmationRequired', data: { totalAnlas: amount },
      })
      expect(await client.listQueue()).toHaveLength(0)
    }
  })

  it('opens the actual source, jumps to controls and swaps the file without losing strength or noise', async () => {
    fixtures()
    await screen.findByLabelText('上传 Img2Img 底图')
    upload('上传 Img2Img 底图', 'first')
    await screen.findByText('已载入重绘底图')
    expect(thumbnail()).toHaveAttribute('src', data('first'))
    expect(screen.getByAltText('重绘底图画布预览')).toHaveAttribute('src', data('first'))
    fireEvent.click(button('调参数'))
    expect(screen.getByLabelText('重绘幅度 Strength')).toHaveFocus()
    change('重绘幅度 Strength', '0.45')
    change('附加噪声 Noise', '0.15')
    upload('更换底图', 'wide')
    await waitFor(() => expect(thumbnail()).toHaveAttribute('src', data('wide')))
    expect(bar()).toHaveTextContent('重绘幅度 0.45')
    expect(bar()).toHaveTextContent('附加噪声 0.15')
    fireEvent.click(button('当前底图 查看大图'))
    const viewer = within(screen.getByRole('dialog', { name: '当前底图' }))
    expect(viewer.getByRole('img')).toHaveAttribute('src', data('wide'))
    fireEvent.click(viewer.getByRole('button', { name: '实际尺寸' }))
    expect(viewer.getByRole('button', { name: '适应窗口' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(viewer.getByRole('button', { name: '移除底图' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByLabelText('当前重绘底图')).toBeNull()
    fireEvent.click(button('撤销'))
    expect(thumbnail()).toHaveAttribute('src', data('wide'))
    expect(screen.getByLabelText('附加噪声 Noise')).toHaveValue('0.15')
  })

  it('separates the source from changing results, re-prices removal, and keeps edits made before undo', async () => {
    const client = fixtures([archived('one', 1), archived('two', 2)])
    const deleted = vi.spyOn(client, 'deleteArchivedImage')
    const enqueue = vi.spyOn(client, 'enqueueGeneration')
    fireEvent.click(await screen.findByRole('button', { name: '设为底图' }))
    expect(button('已用作底图')).toBeDisabled()
    fireEvent.click(button('查看作品 Seed 2'))
    await screen.findByRole('button', { name: '换用此图作底图' })
    expect(thumbnail()).toHaveAttribute('src', data('one'))
    expect(screen.getByAltText('archive two')).toHaveAttribute('src', data('two'))
    await screen.findByText('底图重绘按付费预估')
    fireEvent.click(button('费用明细'))
    expect(screen.getByRole('dialog', { name: '费用明细' })).toHaveTextContent('已启用 Img2Img')
    fireEvent.click(button('关闭费用明细'))
    fireEvent.click(button('移除底图'))
    expect(submit()).toBeDisabled()
    await screen.findByText(/预计免费/)
    change('正向提示词 (Base Prompt)', 'my newer draft')
    fireEvent.click(button('撤销'))
    expect(submit()).toBeDisabled()
    await screen.findByText('底图重绘按付费预估')
    expect(thumbnail()).toHaveAttribute('src', data('one'))
    expect(enqueue).not.toHaveBeenCalled()
    fireEvent.click(submit())
    await screen.findByRole('dialog', { name: /Anlas 支出保护确认/ })
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      prompt: 'my newer draft', img2img: expect.objectContaining({ imageBase64: data('one') }),
    }), 1, null)
    expect(deleted).not.toHaveBeenCalled()
    expect(await client.listQueue()).toHaveLength(0)
  })

  it('uses the decoded gallery original without applying the archived recipe', async () => {
    const user = userEvent.setup()
    fixtures([archived('source', 5, { width: 2048, height: 1024, steps: 36, prompt: 'old' })])
    await screen.findByLabelText('正向提示词 (Base Prompt)')
    change('正向提示词 (Base Prompt)', 'keep this draft')
    await user.click(button('图库'))
    const preview = await screen.findByRole('button', { name: '放大预览' })
    fireEvent.load(within(preview).getByRole('img'))
    await user.click(button('设为底图'))
    expect(thumbnail()).toHaveAttribute('src', data('source'))
    expect(screen.getByLabelText('正向提示词 (Base Prompt)')).toHaveValue('keep this draft')
    expect(screen.getByLabelText('宽度 Width')).toHaveValue(832)
    expect(screen.getByLabelText('步数 Steps')).toHaveValue('23')
    await user.click(button('图库'))
    expect(await screen.findByRole('button', { name: '已用作底图' })).toBeDisabled()
    await user.click(button('工作台'))
    expect(thumbnail()).toHaveAttribute('src', data('source'))
  })

  it('keeps removal available on decode failure and clears undo on full recipe restoration', async () => {
    fixtures([archived('one', 22)])
    fireEvent.click(await screen.findByRole('button', { name: '设为底图' }))
    fireEvent.error(thumbnail())
    expect(bar()).toHaveTextContent('预览失败')
    fireEvent.click(button('移除底图'))
    expect(button('撤销')).toBeVisible()
    fireEvent.click(button('逆向回填参数'))
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
    expect(screen.queryByAltText('Img2Img 底图预览')).toBeNull()
  })

  it('restores raw Base64 from a local recipe and never reuses an old undo after a replacement', async () => {
    fixtures([archived('one', 45, { img2img: { imageBase64: btoa('source'), strength: 0.78, noise: 0.12 } })])
    fireEvent.click(await screen.findByRole('button', { name: '逆向回填参数' }))
    expect(thumbnail()).toHaveAttribute('src', data('source'))
    fireEvent.click(button('移除底图'))
    upload('上传 Img2Img 底图', 'new')
    await screen.findByText('已载入重绘底图')
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
    expect(thumbnail()).toHaveAttribute('src', data('new'))
    fireEvent.click(button('移除底图'))
    fireEvent.click(button('撤销'))
    expect(thumbnail()).toHaveAttribute('src', data('new'))
  })
})
