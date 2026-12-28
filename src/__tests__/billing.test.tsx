import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import { baseAdjustment, batteryValue, chargeReasons, opusStatus } from '../lib/billing'
import { createPreviewIpc } from '../lib/ipc'
import { createDefaultRecipe, estimateBatchCostLocal, OPUS_FREE_MAX_PIXELS } from '../lib/recipe'
import { PRICE_DEBOUNCE_MS } from '../lib/useCostRecipe'
import { useCurrentAccount, useGenerationQuote } from '../lib/useGenerationQuote'
import type { AccountState, CostEstimate, QueueRow } from '../types/domain'

const opus: AccountState = {
  tier: 3, active: true, isOpus: true, expiresAt: 4_102_444_800, accountType: 0,
  fixedTrainingStepsLeft: 920, purchasedTrainingSteps: 145, anlasBalance: 1065,
  perks: { maxPriorityActions: null, startPriority: null, contextTokens: 28672,
    unlimitedMaxPriority: true, moduleTrainingSteps: null },
  usageBattery: { available: true, percent: 72, purchasedPercent: 0, timeUntilNextPercent: 90,
    remaining: null, capacity: null },
}
const base = createDefaultRecipe()
const generate = () => screen.getByRole('button', { name: '生成 / 加入队列' })
const price = () => screen.getByRole('region', { name: '生成触发栏' })
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
afterEach(() => vi.useRealTimers())

describe('Billing explanations and one-click adjustments', () => {
  it('distinguishes grid rounding, effective steps and a single multi-image request', () => {
    const boundary = { ...base, width: 1055, height: 1024, steps: 28 }
    expect(baseAdjustment(boundary)).toBeNull()
    expect(chargeReasons(boundary, opus, null)).toEqual([])
    expect(chargeReasons({ ...boundary, width: 1056, steps: 29, nSamples: 2 }, opus, null)).toEqual([
      '超过 1,048,576 像素', '超过 28 步', '单次 2 张',
    ])
    expect(baseAdjustment({ ...base, effort: 'medium', steps: 50 })).toBeNull()
    expect(baseAdjustment({ ...base, width: 1024, height: 1536, steps: 29, nSamples: 3 }))
      .toEqual({ width: 832, height: 1216, steps: 28, nSamples: 1 })
  })

  it('keeps extreme landscape and portrait adjustments legal without growing a side', () => {
    for (const [width, height] of [[4096, 768], [1216, 1536], [768, 4096], [2048, 1024]]) {
      const adjusted = { ...base, ...baseAdjustment({ ...base, width, height }) }
      expect(adjusted.width * adjusted.height).toBeLessThanOrEqual(OPUS_FREE_MAX_PIXELS)
      expect(adjusted.width).toBeLessThanOrEqual(width)
      expect(adjusted.height).toBeLessThanOrEqual(height)
      expect(adjusted.width % 64 + adjusted.height % 64).toBe(0)
      expect(baseAdjustment(adjusted)).toBeNull()
    }
  })

  it('shows unknown, denied, rounded and boosted battery states without granting free service', () => {
    const usage = opus.usageBattery
    expect(batteryValue()).toBe('—')
    expect(batteryValue({ ...usage, available: false, percent: 0 })).toBe('0%')
    expect(batteryValue({ ...usage, available: false })).toBe('不可用')
    expect(batteryValue({ ...usage, percent: 0 })).toBe('<1%')
    expect(batteryValue({ ...usage, percent: 142 })).toBe('142%')
    const denied = { ...opus, usageBattery: { ...usage, available: false } }
    expect(chargeReasons(base, denied, null)).toEqual(['V5 电量不可用'])
    expect(chargeReasons(createDefaultRecipe('nai-diffusion-4-5-full'), denied, null)).toEqual([])
    expect(opusStatus(null)).toBe('账户未验证')
    expect(opusStatus({ ...opus, stale: true })).toBe('账户信息待刷新')
    expect(opusStatus({ ...opus, expiresAt: null })).toBe('Opus 权益未核实')
    expect(opusStatus({ ...opus, expiresAt: 1 })).toBe('Opus 已过期')
  })

  it('keeps reference charges visible even when the base price is waived', () => {
    const recipe = { ...base, preciseReferences: [{ enabled: true, imageBase64: 'YQ==',
      kind: 'character' as const, strength: 1, fidelity: 1, preferSameOutfit: false }] }
    const estimate = estimateBatchCostLocal([recipe, recipe], opus)
    expect(estimate.totalAnlas).toBe(10)
    expect(chargeReasons(recipe, opus, estimate)).toEqual(['精准参考 +10'])
    expect(baseAdjustment(recipe)).toBeNull()
  })

  it('expires an active account while idle and re-quotes without a page refresh', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_800_000_000_000)
    const expiring = { ...opus, expiresAt: 1_800_000_001 }
    const client = createPreviewIpc(expiring)
    const requests = vi.spyOn(client, 'estimateCost')
    const { result } = renderHook(() => {
      const account = useCurrentAccount(expiring)
      return useGenerationQuote(client, true, base, 1, account, 0)
    })
    await act(() => vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS))
    expect(result.current.estimate?.totalAnlas).toBe(0)
    await act(() => vi.advanceTimersByTimeAsync(1000 - PRICE_DEBOUNCE_MS))
    expect(result.current.estimate).toBeNull()
    await act(() => vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS))
    expect(result.current.estimate?.totalAnlas).toBeGreaterThan(0)
    expect(requests).toHaveBeenCalledTimes(2)
  })

  it('ignores late prices and never forwards a display token as authority to spend', async () => {
    vi.useFakeTimers()
    const client = createPreviewIpc(opus)
    let complete!: (estimate: CostEstimate) => void
    const slow = new Promise<CostEstimate>((resolve) => { complete = resolve })
    vi.spyOn(client, 'estimateCost').mockReturnValueOnce(slow)
    const { result, rerender } = renderHook(
      (recipe) => useGenerationQuote(client, true, recipe, 1, opus, 0), { initialProps: base })
    await act(() => vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS))
    rerender({ ...base, steps: 29 })
    await act(() => vi.advanceTimersByTimeAsync(PRICE_DEBOUNCE_MS))
    const amount = result.current.estimate?.totalAnlas
    expect(amount).toBeGreaterThan(0)
    expect(result.current.estimate?.allowPaidSpendToken).toBeNull()
    await act(async () => complete(estimateBatchCostLocal([base], opus)))
    expect(result.current.estimate?.totalAnlas).toBe(amount)
    rerender(base)
    expect(result.current.estimate).toBeNull()
  })
})

describe('Integrated studio entry points', () => {
  it('shows both balances and reveals their components without another settings button', async () => {
    render(<App client={createPreviewIpc(opus)} />)
    const meter = await screen.findByRole('button', { name: /付费点数.*Anlas.*V5 免费电量/ })
    expect(meter).toHaveTextContent('付费点数1,065 Anlas')
    expect(meter).toHaveTextContent('V5 免费电量72%')
    expect(meter).toHaveAccessibleName(/付费点数.*1,065.*V5 免费电量.*72%/)
    expect(meter).toHaveAccessibleDescription(/Opus.*已连接/)
    fireEvent.click(meter)
    const dialog = within(screen.getByRole('dialog', { name: '账户用量' }))
    expect(dialog.getByRole('region', { name: '账户用量详情' })).toHaveAttribute('tabindex', '0')
    expect(dialog.getByLabelText('点数构成')).toHaveTextContent('订阅点数920另购点数145')
    expect(dialog.getByLabelText('电量构成')).toHaveTextContent('约 2 分钟')
    fireEvent.click(dialog.getByRole('button', { name: '关闭账户用量' }))
    expect(screen.getByRole('button', { name: '令牌与设置' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'XY 矩阵' })).toBeVisible()
    expect(screen.getByRole('tab', { name: /生成队列/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /^队列/ })).toBeNull()
  })

  it('preserves authored content and repeat count when adjusting paid parameters', async () => {
    const client = createPreviewIpc(opus)
    const submit = vi.spyOn(client, 'enqueueGeneration').mockResolvedValue([])
    render(<App client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: '填入示例提示词' }))
    const prompt = screen.getByLabelText(/正向提示词/, { selector: 'textarea' }) as HTMLTextAreaElement
    await waitFor(() => expect(prompt).toHaveFocus())
    const text = prompt.value
    expect(text).toContain('moonlit lake')
    fireEvent.click(screen.getByRole('button', { name: /大竖图.*付费/ }))
    change('步数 Steps', '35')
    change('单次张数 Samples', '2')
    change('批量生成次数', '3')
    await waitFor(() => expect(generate()).toBeEnabled())
    expect(price()).toHaveTextContent('超过 1,048,576 像素 · 超过 28 步 · 单次 2 张')
    fireEvent.click(screen.getByRole('button', { name: '费用明细' }))
    const dialog = within(screen.getByRole('dialog', { name: '费用明细' }))
    const body = dialog.getByRole('region', { name: '费用明细正文' })
    expect(body).toHaveAttribute('tabindex', '0')
    body.focus()
    expect(body).toHaveFocus()
    expect(dialog.getByText(/3 次 × 每次 2 张/)).toHaveTextContent('共 6 张')
    expect(dialog.getByText(/832 × 1216/)).toHaveTextContent('28 步')
    fireEvent.click(dialog.getByRole('button', { name: '调回基础范围' }))
    expect(generate()).toBeDisabled()
    expect(prompt).toHaveValue(text)
    expect(screen.getByLabelText('批量生成次数')).toHaveValue('3')
    expect(screen.getByLabelText('单次张数 Samples')).toHaveValue('1')
    expect(submit).not.toHaveBeenCalled()
    await waitFor(() => expect(price()).toHaveTextContent('预计免费 0 Anlas'))
    fireEvent.click(generate())
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      prompt: text, steps: 28, width: 832, height: 1216, nSamples: 1,
    }), 3, null)
  })

  it('disables submission on a quote error, allows retry and never displays a raw exception', async () => {
    const client = createPreviewIpc()
    vi.spyOn(client, 'estimateCost').mockRejectedValueOnce({ code: 'Network', message: 'hidden-detail' })
    render(<App client={client} />)
    expect(await screen.findByText('预估失败')).toBeVisible()
    expect(document.body).not.toHaveTextContent('hidden-detail')
    expect(generate()).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '费用明细' }))
    fireEvent.click(screen.getByRole('button', { name: '重新预估' }))
    await waitFor(() => expect(generate()).toBeEnabled())
    expect(price()).toHaveTextContent('账户未验证')
  })

  it('guards fast IPC against double clicks and key auto-repeat but accepts another Enter', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc(opus)
    const enqueue = vi.spyOn(client, 'enqueueGeneration').mockResolvedValue([])
    render(<App client={client} />)
    await screen.findByText(/预计免费/)
    await user.dblClick(generate())
    expect(enqueue).toHaveBeenCalledOnce()
    generate().focus()
    await user.keyboard('{Enter>4/}')
    expect(enqueue).toHaveBeenCalledTimes(2)
    await user.keyboard('{Enter}')
    expect(enqueue).toHaveBeenCalledTimes(3)
  })

  it('keeps one way back to active work in the gallery without duplicating the queue tab', async () => {
    const row: QueueRow = { id: 'queued', status: 'Paused', recipe: base, resolved: null, estimatedAnlas: 0,
      sweepId: null, archivedImageIds: [], createdAt: 1, error: null }
    const client = createPreviewIpc()
    vi.spyOn(client, 'listQueue').mockResolvedValue([row])
    render(<App client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: '图库' }))
    fireEvent.click(await screen.findByRole('button', { name: '队列 1' }))
    expect(screen.getByRole('tab', { name: /生成队列/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('button', { name: '队列 1' })).toBeNull()
    expect(screen.getByRole('button', { name: 'XY 矩阵' })).toBeVisible()
  })
})
