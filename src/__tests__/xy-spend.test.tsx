import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { GuardrailModal } from '../components/GuardrailModal'
import { XySweepModal } from '../components/XySweepModal'
import { createPreviewIpc } from '../lib/ipc'
import { createDefaultRecipe } from '../lib/recipe'
import type { AccountState, CostEstimate } from '../types/domain'

const account: AccountState = {
  tier: 3, active: true, isOpus: true, expiresAt: 4102444800, accountType: 0,
  fixedTrainingStepsLeft: 200, purchasedTrainingSteps: 55, anlasBalance: 255,
  perks: {
    maxPriorityActions: null, startPriority: null, contextTokens: 28672,
    unlimitedMaxPriority: true, moduleTrainingSteps: null,
  },
  usageBattery: {
    available: true, percent: 52, purchasedPercent: 0,
    timeUntilNextPercent: 30, remaining: null, capacity: null,
  },
}

const free: CostEstimate = {
  totalAnlas: 0, allowPaidSpendToken: null,
  lineItems: [{ label: 'Opus free generation', quantity: 4, unitAnlas: 0, totalAnlas: 0 }],
}
const paid: CostEstimate = {
  totalAnlas: 100, allowPaidSpendToken: 'test-paid-100',
  lineItems: [{ label: 'Generation (nai-diffusion-5-full)', quantity: 4, unitAnlas: 25, totalAnlas: 100 }],
}

function editorProps() {
  return {
    recipe: createDefaultRecipe(), snippets: [], client: createPreviewIpc(account),
    busy: false, submissionError: '', onSubmitSweep: vi.fn(), onClose: vi.fn(),
  }
}
const submit = () => screen.getByRole('button', { name: /提交 XY 矩阵扫描/ })
const change = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })

describe('XY pricing and editing', () => {
  it('invalidates a quote for account and cache changes, ignoring a late old reply', async () => {
    const props = editorProps()
    let resolveOld!: (value: CostEstimate) => void
    const oldReply = new Promise<CostEstimate>((resolve) => { resolveOld = resolve })
    const estimate = vi.spyOn(props.client, 'estimateXyCost')
      .mockResolvedValueOnce(free).mockReturnValueOnce(oldReply).mockResolvedValueOnce(paid)
    const { rerender } = render(<XySweepModal {...props} account={account} quoteRevision={0} />)
    await waitFor(() => expect(submit()).toBeEnabled())
    const empty = { ...account, usageBattery: { ...account.usageBattery, available: false, percent: 0 } }
    rerender(<XySweepModal {...props} account={empty} quoteRevision={0} />)
    expect(submit()).toBeDisabled()
    await waitFor(() => expect(estimate).toHaveBeenCalledTimes(2))
    rerender(<XySweepModal {...props} account={empty} quoteRevision={1} />)
    await waitFor(() => expect(submit()).toBeEnabled())
    await act(async () => resolveOld(free))
    expect(screen.getByLabelText('矩阵费用预估')).toHaveTextContent('100 Anlas')
    expect(estimate).toHaveBeenCalledTimes(3)
    fireEvent.click(submit())
    expect(props.onSubmitSweep).toHaveBeenCalledWith(expect.objectContaining({
      recipe: expect.objectContaining({ nSamples: 1 }),
    }))
  })

  it('ignores the second click of a quick XY submission but accepts a separate keyboard action', async () => {
    const props = editorProps()
    render(<XySweepModal {...props} account={account} />)
    await waitFor(() => expect(submit()).toBeEnabled())
    fireEvent.click(submit(), { detail: 1 })
    fireEvent.click(submit(), { detail: 2 })
    expect(props.onSubmitSweep).toHaveBeenCalledOnce()
    fireEvent.click(submit(), { detail: 0 })
    expect(props.onSubmitSweep).toHaveBeenCalledTimes(2)
  })

  it('keeps axis drafts separate and does not append samplers or CFG values as prompt text', () => {
    const props = editorProps()
    render(<XySweepModal {...props} snippets={[{ id: 'a', name: '光影', text: 'rim' }]} />)
    change('X 轴取值列表', '4, 6, 8')
    change(/^X 轴变量/, 'snippet')
    fireEvent.click(screen.getByRole('button', { name: '+ 光影' }))
    expect(screen.getByLabelText('X 轴取值列表')).toHaveValue('id:a')
    change(/^X 轴变量/, 'scale')
    expect(screen.getByLabelText('X 轴取值列表')).toHaveValue('4, 6, 8')
    change(/^X 轴变量/, 'snippet')
    expect(screen.getByLabelText('X 轴取值列表')).toHaveValue('id:a')
  })

  it('toggles a quick sampler in place without adding a duplicate run or losing the Y draft', () => {
    const props = editorProps()
    render(<XySweepModal {...props} />)
    const sampler = screen.getByRole('button', { name: 'Euler Ancestral' })
    expect(sampler).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(sampler)
    expect(sampler).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByLabelText('Y 轴取值列表')).toHaveValue('k_dpmpp_2m_sde')
    fireEvent.click(sampler)
    const toggle = screen.getByRole('checkbox', { name: /启用 Y 轴/ })
    fireEvent.click(toggle)
    expect(screen.queryByLabelText('Y 轴取值列表')).toBeNull()
    expect(screen.getByLabelText('矩阵费用预估')).toHaveTextContent('2 × 1 = 2 格')
    fireEvent.click(toggle)
    expect(screen.getByLabelText('Y 轴取值列表')).toHaveValue('k_dpmpp_2m_sde, k_euler_ancestral')
  })

  it('explains duplicate and unsupported axes before asking for any values', () => {
    const props = editorProps()
    render(<XySweepModal {...props} />)
    change(/^X 轴变量/, 'sampler')
    expect(screen.getByRole('alert')).toHaveTextContent('不能测试相同的参数')
    change(/^X 轴变量/, 'referenceStrength')
    expect(screen.getByRole('alert')).toHaveTextContent('需要先启用至少 1 张精准参考图')
    change(/^X 轴变量/, 'vibeStrength')
    expect(screen.getByRole('alert')).toHaveTextContent('需要在 V4.5 模型下')
    expect(submit()).toBeDisabled()
  })

  it('does not report the expansion cap as an exact image count for a large range', () => {
    const props = editorProps()
    render(<XySweepModal {...props} />)
    change('X 轴取值列表', '1-50000')
    expect(screen.getByLabelText('矩阵费用预估')).toHaveTextContent('超过 40 格')
    expect(submit()).toBeDisabled()
    expect(submit()).not.toHaveTextContent('82 格')
  })

  it('distinguishes the 28-step boundary, uses one image per cell and preserves the submitted recipe', async () => {
    const props = editorProps()
    const quote = vi.spyOn(props.client, 'estimateXyCost')
    const recipe = { ...props.recipe, prompt: 'ink', nSamples: 3, width: 1025, height: 1024, seed: 0 }
    render(<XySweepModal {...props} recipe={recipe} account={account} />)
    change('Y 轴变量', 'steps')
    change('Y 轴取值列表', '28, 29')
    await waitFor(() => expect(submit()).toBeEnabled())
    expect(screen.getByText('2 格减免')).toBeVisible()
    expect(screen.getByText('2 格收费')).toBeVisible()
    expect(screen.getByText('每格 1,048,576 像素')).toBeVisible()
    expect(screen.getByText('有效 28、29 步')).toBeVisible()
    expect(screen.getByText('达到 29 步')).toHaveClass('xy-charged')
    // 2 × 28-step cells waived, plus 2 × 32 Anlas for 29 steps at 1024².
    expect(screen.getByLabelText('矩阵费用预估')).toHaveTextContent('预计总消耗 64 Anlas')
    expect(quote.mock.calls.at(-1)?.[0].recipe).toMatchObject({ prompt: '', seed: 0, nSamples: 1 })
    fireEvent.click(submit())
    expect(props.onSubmitSweep.mock.calls[0][0].recipe).toMatchObject({ prompt: 'ink', seed: 0, nSamples: 1 })
    expect(recipe.nSamples).toBe(3)
  })

  it('explains the aligned size and expired subscription without claiming a free zero balance', async () => {
    const expired = { ...account, expiresAt: 1 }
    const props = editorProps()
    const recipe = { ...props.recipe, width: 1024, height: 1056 }
    render(<XySweepModal {...props} client={createPreviewIpc(expired)} recipe={recipe} account={expired} />)
    await waitFor(() => expect(submit()).toBeEnabled())
    expect(screen.getByText(/1024 × 1088/)).toBeVisible()
    expect(screen.getByText('超过 1,048,576 像素')).toHaveClass('xy-charged')
    expect(screen.getByText(/Opus 已过期/)).toBeVisible()
    expect(screen.getByText('4 格收费')).toBeVisible()
    expect(screen.getByLabelText('矩阵费用预估')).not.toHaveTextContent('预计免费')
  })

  it.each([false, null])('does not infer V5 free runs from the meter when availability is %s', async (available) => {
    const empty = { ...account, usageBattery: { ...account.usageBattery, available } }
    const props = editorProps()
    render(<XySweepModal {...props} client={createPreviewIpc(empty)} account={empty} />)
    await waitFor(() => expect(submit()).toBeEnabled())
    expect(screen.getByText(available === null ? /V5 免费电量未知/ : /V5 免费电量不可用/)).toBeVisible()
    expect(screen.getByText('4 格收费')).toBeVisible()
  })

  it('warns about a fresh low balance and disabled protection before submitting an XY sweep', async () => {
    const low = { ...account, anlasBalance: 1, isOpus: false, tier: 1 }
    const props = editorProps()
    const client = createPreviewIpc(low)
    const { rerender } = render(<XySweepModal {...props} client={client} account={low} guarded={false} />)
    await waitFor(() => expect(submit()).toBeEnabled())
    expect(submit()).toHaveAccessibleDescription(/余额低于本次预估.+扣费保护已关/)
    rerender(<XySweepModal {...props} client={client} account={{ ...low, stale: true }} guarded={false} />)
    await waitFor(() => expect(submit()).toBeEnabled())
    expect(submit()).toHaveAccessibleDescription('扣费保护已关，提交时不会再次确认。')
  })

  it('reports Medium fixed steps and reference promotion without calling the whole sweep free', async () => {
    const props = editorProps()
    const recipe = { ...createDefaultRecipe('nai-diffusion-5-full-medium'), steps: 14 }
    const { rerender } = render(<XySweepModal {...props} recipe={recipe} account={account} />)
    await waitFor(() => expect(submit()).toBeEnabled())
    expect(screen.getByText('有效 14 步')).toBeVisible()
    expect(screen.getByText(/Medium 固定为 14 步/)).toBeVisible()
    expect(screen.getByLabelText('矩阵费用预估')).toHaveTextContent('预计免费 · 0 Anlas')
    const ref = {
      enabled: true, imageBase64: 'preview-only', kind: 'style' as const,
      strength: 0.6, fidelity: 1, preferSameOutfit: false,
    }
    rerender(<XySweepModal {...props} recipe={{ ...recipe, preciseReferences: [ref] }} account={account} />)
    expect(submit()).toBeDisabled()
    await waitFor(() => expect(submit()).toBeEnabled())
    expect(screen.getByText('有效 28 步')).toBeVisible()
    expect(screen.getByText(/自动升为 High/)).toBeVisible()
    expect(screen.getByText('4 格减免')).toBeVisible()
    expect(screen.getByText('附加费 20 Anlas')).toBeVisible()
    expect(screen.getByLabelText('矩阵费用预估')).toHaveTextContent('预计总消耗 20 Anlas')
    fireEvent.click(screen.getByText('费用明细'))
    expect(screen.getByRole('region', { name: 'Anlas 消费明细' })).toHaveTextContent('精准参考')
  })

  it('uses actual effort for mixed cells and counts a one-time fee from the native quote only once', async () => {
    const props = editorProps()
    const { rerender } = render(<XySweepModal {...props} account={account} />)
    change(/^X 轴变量/, 'effort')
    change('X 轴取值列表', 'medium, high')
    change('Y 轴变量', 'steps')
    change('Y 轴取值列表', '28, 32')
    await waitFor(() => expect(submit()).toBeEnabled())
    expect(screen.getByText('有效 14、28、32 步')).toBeVisible()
    expect(screen.getByText('3 格减免')).toBeVisible()
    expect(screen.getByText('1 格收费')).toBeVisible()
    change(/^X 轴变量/, 'scale')
    change('Y 轴变量', 'sampler')
    vi.spyOn(props.client, 'estimateXyCost').mockResolvedValue({
      totalAnlas: 2, allowPaidSpendToken: 'display-only',
      lineItems: [...free.lineItems, { label: 'New Vibe encodings', quantity: 1, unitAnlas: 2, totalAnlas: 2 }],
    })
    rerender(<XySweepModal {...props} recipe={createDefaultRecipe('nai-diffusion-4-5-full')} account={account} />)
    await waitFor(() => expect(submit()).toBeEnabled())
    expect(screen.getByText('附加费 2 Anlas')).toBeVisible()
    expect(screen.getByLabelText('矩阵费用预估')).toHaveTextContent('预计总消耗 2 Anlas')
    expect(screen.getByText(/V4.5 无需 V5 免费电量/)).toBeVisible()
  })

  it('keeps invalid seeds editable, allows quote retry and blocks a submit while the quote failed', async () => {
    const props = editorProps()
    const estimate = vi.spyOn(props.client, 'estimateXyCost')
      .mockRejectedValueOnce({ code: 'Network' }).mockResolvedValueOnce(free)
    render(<XySweepModal {...props} account={account} />)
    change('锁定共享对比种子 Seed', '12345678901')
    expect(screen.getByRole('alert')).toHaveTextContent('共享种子')
    expect(submit()).toBeDisabled()
    change('锁定共享对比种子 Seed', '1234567890')
    const retry = await screen.findByRole('button', { name: '重新预估' })
    expect(screen.getByRole('alert')).toHaveTextContent('无法连接')
    expect(submit()).toBeDisabled()
    fireEvent.click(retry)
    await waitFor(() => expect(submit()).toBeEnabled())
    expect(estimate).toHaveBeenCalledTimes(2)
    expect(props.onSubmitSweep).not.toHaveBeenCalled()
  })
})

describe('Paid confirmation', () => {
  it('does not let a double-click accept a replacement price, even after a fast IPC response', () => {
    const props = { actionTitle: 'XY 变量矩阵', busy: false, onCancel: vi.fn(), onConfirm: vi.fn(), account }
    const { rerender } = render(<GuardrailModal {...props} estimate={paid} />)
    fireEvent.click(screen.getByRole('button', { name: /确认消耗 100 Anlas/ }), { detail: 1 })
    const newer = {
      totalAnlas: 120, allowPaidSpendToken: 'test-paid-120',
      lineItems: [{ label: 'Generation (nai-diffusion-5-full)', quantity: 4, unitAnlas: 30, totalAnlas: 120 }],
    }
    rerender(<GuardrailModal {...props} estimate={newer} />)
    const updated = screen.getByRole('button', { name: /确认消耗 120 Anlas/ })
    fireEvent.click(updated, { detail: 2 })
    expect(props.onConfirm.mock.calls).toEqual([['test-paid-100']])
    fireEvent.click(updated, { detail: 0 })
    expect(props.onConfirm.mock.calls).toEqual([['test-paid-100'], ['test-paid-120']])
  })

  it.each([null, '', '  '])('does not submit a paid quote with an unusable approval token (%s)', (token) => {
    const confirm = vi.fn()
    render(<GuardrailModal estimate={{ ...paid, allowPaidSpendToken: token }} account={account}
      actionTitle="XY 变量矩阵" busy={false} onCancel={vi.fn()} onConfirm={confirm} />)
    const button = screen.getByRole('button', { name: /确认消耗/ })
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(confirm).not.toHaveBeenCalled()
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('重新提交')
  })

  it('moves focus off the paid action when the quote changes and passes only the new approval', () => {
    const props = { actionTitle: 'XY 变量矩阵', busy: false, onCancel: vi.fn(), onConfirm: vi.fn() }
    const { rerender } = render(<GuardrailModal {...props} estimate={paid} account={account} />)
    const approve = screen.getByRole('button', { name: /确认消耗/ })
    expect(screen.getByText('155 Anlas')).toBeVisible()
    approve.focus()
    const refreshed = { ...paid, allowPaidSpendToken: 'test-new-quote' }
    rerender(<GuardrailModal {...props} estimate={refreshed} account={{ ...account, stale: true }} />)
    expect(screen.getByRole('button', { name: '取消' })).toHaveFocus()
    expect(screen.getByRole('alert')).toHaveTextContent('费用预估已更新')
    expect(screen.queryByText('155 Anlas')).toBeNull()
    fireEvent.click(approve)
    expect(props.onConfirm).toHaveBeenCalledWith('test-new-quote')
  })

  it('prevents closing while submitting, warns about shortfalls and accepts cancellation when idle', () => {
    const props = {
      estimate: paid, account: { ...account, anlasBalance: 75 },
      actionTitle: 'XY 变量矩阵', onCancel: vi.fn(), onConfirm: vi.fn(),
    }
    const { rerender } = render(<GuardrailModal {...props} busy />)
    const dialog = screen.getByRole('dialog')
    fireEvent(dialog, new Event('cancel', { cancelable: true }))
    fireEvent.click(dialog)
    expect(props.onCancel).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /确认消耗/ })).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent('余额低于')
    expect(screen.getByText('25 Anlas')).toBeVisible()
    rerender(<GuardrailModal {...props} busy={false} />)
    fireEvent(dialog, new Event('cancel', { cancelable: true }))
    expect(props.onCancel).toHaveBeenCalledOnce()
    expect(props.onConfirm).not.toHaveBeenCalled()
  })
})
