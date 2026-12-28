import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { emit } from '@tauri-apps/api/event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { productName, version } from '../../src-tauri/tauri.conf.json'
import App from '../App'
import { createPreviewIpc, createStudioIpc } from '../lib/ipc'
import type { AccountState, StudioSettings } from '../types/domain'

const opus: AccountState = {
  tier: 3, active: true, isOpus: true, expiresAt: 4102444800, accountType: 0,
  perks: {
    maxPriorityActions: null, startPriority: null, contextTokens: 28672,
    unlimitedMaxPriority: true, moduleTrainingSteps: null,
  },
  fixedTrainingStepsLeft: 920,
  purchasedTrainingSteps: 145,
  anlasBalance: 1065,
  usageBattery: {
    available: true, percent: 72, purchasedPercent: 0, timeUntilNextPercent: 90,
    remaining: null, capacity: null,
  },
}

async function openSettings(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: '令牌与设置' }))
  return within(screen.getByRole('dialog'))
}

afterEach(() => {
  clearMocks()
  window.localStorage.clear()
  window.sessionStorage.clear()
})

describe('Token Vault and account state', () => {
  it('shows the packaged desktop version in settings', async () => {
    const user = userEvent.setup()
    render(<App client={createPreviewIpc()} />)
    const modal = await openSettings(user)
    expect(modal.getByText(`${productName} v${version}`)).toBeVisible()
  })

  it('sends a masked password input only to save_api_token and refreshes the live subscription', async () => {
    const user = userEvent.setup()
    const initial = await createPreviewIpc().getBootstrapState()
    const calls = vi.fn((command: string) => {
      switch (command) {
        case 'get_bootstrap_state': return initial
        case 'save_api_token': return { hasToken: true, maskedToken: 'pst-••••' }
        case 'refresh_account_state': return opus
        case 'clear_api_token': return initial.token
        default: throw Error('unexpected command')
      }
    })
    mockIPC(calls, { shouldMockEvents: true })
    const client = createStudioIpc()
    expect(client.preview).toBe(false)
    const { unmount } = render(<App client={client} />)
    const modal = await openSettings(user)
    const password = modal.getByLabelText('NovelAI API 令牌')
    expect(password).toHaveAttribute('type', 'password')
    const secret = 'pst-local-fixture-only'
    await user.type(password, secret)
    await user.click(modal.getByRole('button', { name: '保存令牌' }))
    expect(calls).toHaveBeenCalledWith('save_api_token', { token: secret })
    expect(calls).toHaveBeenCalledWith('refresh_account_state', expect.anything())
    expect(password).toHaveValue('')
    expect(document.body.innerHTML).not.toContain(secret)
    expect(localStorage).toHaveLength(0)
    expect(sessionStorage).toHaveLength(0)
    expect(modal.getByText(/pst-••••/)).toBeVisible()
    expect(screen.getByText('Opus')).toBeVisible()
    expect(screen.getByTitle('订阅 920 + 购买 145')).toHaveTextContent('1,065 Anlas')
    expect(screen.getByRole('button', { name: /V5 免费电量.*72%/ })).toBeVisible()
    await user.type(password, 'pst-replacement')
    await user.click(modal.getByRole('button', { name: '更新令牌' }))
    expect(calls).toHaveBeenCalledWith('save_api_token', { token: 'pst-replacement' })
    expect(password).toHaveValue('')
    await user.click(modal.getByRole('button', { name: '刷新订阅' }))
    expect(calls.mock.calls.filter(([cmd]) => cmd === 'refresh_account_state')).toHaveLength(3)

    await act(async () => {
      await emit('AccountUpdated', {
        ...opus, isOpus: false, tier: 2,
        usageBattery: { ...opus.usageBattery, percent: 0, available: false },
      })
    })
    expect(screen.queryByText('Opus')).not.toBeInTheDocument()
    expect(screen.getByText('Tier 2')).toBeVisible()
    expect(screen.getByRole('button', { name: /V5 免费电量.*0%/ })).toBeVisible()
    await user.click(modal.getByRole('button', { name: '清除令牌' }))
    await user.click(modal.getByRole('button', { name: '确认清除' }))
    expect(screen.getByText('未连接')).toBeVisible()
    expect(screen.queryByText(/pst-••••/)).not.toBeInTheDocument()
    expect(screen.queryByText('1,065')).not.toBeInTheDocument()
    unmount()
    await Promise.resolve()
  })

  it('keeps the last balance visible during a refresh and marks a network failure as stale', async () => {
    const user = userEvent.setup()
    const memory = createPreviewIpc(opus)
    await memory.saveApiToken('pst-example')
    const client = { ...memory, preview: false }
    render(<App client={client} />)
    expect(await screen.findByText('1,065')).toBeVisible()
    let reject!: (reason: unknown) => void
    vi.spyOn(client, 'refreshAccountState').mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
    const modal = await openSettings(user)
    await user.click(modal.getByRole('button', { name: '刷新订阅' }))
    expect(screen.getByText('1,065')).toBeVisible()
    await act(async () => reject({ code: 'Network' }))
    expect(screen.getByText('上次余额')).toBeVisible()
    expect(screen.getByText('1,065')).toBeVisible()
    expect(modal.queryByText('已连接')).not.toBeInTheDocument()
  })

  it('refreshes a saved desktop credential on launch, then discards stale data on failure', async () => {
    const user = userEvent.setup()
    const memory = createPreviewIpc(opus)
    await memory.saveApiToken('pst-example')
    const client = { ...memory, preview: false }
    const refresh = vi.spyOn(client, 'refreshAccountState')
    render(<App client={client} />)
    expect(await screen.findByText('Opus')).toBeVisible()
    expect(refresh).toHaveBeenCalledOnce()
    refresh.mockRejectedValueOnce({ code: 'Unauthorized', message: 'pst-never-echo' })
    const modal = await openSettings(user)
    await user.click(modal.getByRole('button', { name: '刷新订阅' }))
    expect(modal.getByRole('alert')).toHaveTextContent('拒绝了此令牌')
    expect(document.body).not.toHaveTextContent('pst-never-echo')
    expect(screen.queryByText('Opus')).not.toBeInTheDocument()
    expect(screen.getByText('未连接')).toBeVisible()
  })

  it('keeps standalone preview ephemeral and never fabricates a live balance', async () => {
    const user = userEvent.setup()
    const client = createStudioIpc()
    expect(client.preview).toBe(true)
    render(<App client={client} />)
    const modal = await openSettings(user)
    const password = modal.getByLabelText('NovelAI API 令牌')
    await user.type(password, 'invalid')
    await user.click(modal.getByRole('button', { name: '保存令牌' }))
    expect(modal.getByRole('alert')).toHaveTextContent('pst-')
    expect(password).toHaveValue('')
    await user.type(password, 'pst-test-preview')
    await user.click(modal.getByRole('button', { name: '保存令牌' }))
    expect(modal.getByText(/已模拟保存/)).toBeVisible()
    expect(JSON.stringify(await client.getBootstrapState())).not.toContain('pst-test-preview')
    await user.click(modal.getByRole('button', { name: '测试连接' }))
    expect(modal.getByRole('alert')).toHaveTextContent('浏览器预览无法验证订阅')
    expect(screen.getByText('未连接')).toBeVisible()
    expect((await createPreviewIpc().getBootstrapState()).token.hasToken).toBe(false)
  })
})

describe('Studio settings', () => {
  it('persists the guardrail toggle across remounts without losing the selected directory', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc()
    const first = render(<App client={client} />)
    const modal = await openSettings(user)
    await user.type(modal.getByLabelText('PNG 归档目录'), '/Pictures/作品')
    await user.click(modal.getByRole('button', { name: '保存目录' }))
    await user.click(modal.getByRole('button', { name: '关闭设置' }))
    const guard = screen.getByRole('switch', { name: '扣费保护' })
    expect(guard).toBeChecked()
    await user.click(guard)
    expect(guard).not.toBeChecked()
    first.unmount()
    render(<App client={client} />)
    expect(await screen.findByRole('switch')).not.toBeChecked()
    const reopened = await openSettings(user)
    expect(reopened.getByLabelText('PNG 归档目录')).toHaveValue('/Pictures/作品')
    await user.click(reopened.getByRole('button', { name: '关闭设置' }))
    expect((await client.getBootstrapState()).settings.anlasGuardrailEnabled).toBe(false)
    await user.click(screen.getByRole('button', { name: '图库' }))
    expect(screen.getByRole('heading', { name: '本地图库' })).toBeVisible()
  })

  it('leaves the guardrail enabled when the settings write fails', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc()
    vi.spyOn(client, 'updateSettings').mockRejectedValueOnce({ code: 'Database' })
    render(<App client={client} />)
    const guard = await screen.findByRole('switch')
    await user.click(guard)
    expect(screen.getByRole('alert')).toHaveTextContent('无法读写本地设置')
    expect(guard).toBeChecked()
  })

  it('uses the native directory picker, ignores cancel, and persists a complete typed settings row', async () => {
    const user = userEvent.setup()
    const client = { ...createPreviewIpc(), preview: false }
    vi.spyOn(client, 'chooseArchiveDirectory').mockResolvedValueOnce(null).mockResolvedValueOnce('/Pictures/PNG')
    const update = vi.spyOn(client, 'updateSettings')
    render(<App client={client} />)
    const modal = await openSettings(user)
    const choose = modal.getByRole('button', { name: '选择目录' })
    await user.click(choose)
    expect(update).not.toHaveBeenCalled()
    await user.click(choose)
    const settings: StudioSettings = {
      archiveDir: '/Pictures/PNG', anlasGuardrailEnabled: true, defaultModel: 'nai-diffusion-5-full',
      streamPreviews: true, requestIntervalMs: 1500,
    }
    await waitFor(() => expect(update).toHaveBeenCalledWith(settings))
    expect(modal.getByLabelText('PNG 归档目录')).toHaveValue('/Pictures/PNG')
  })
})

describe('Balance events racing desktop reads', () => {
  const latest: AccountState = {
    ...opus, fixedTrainingStepsLeft: 12, purchasedTrainingSteps: 0, anlasBalance: 12,
    usageBattery: { ...opus.usageBattery, percent: 0, available: false },
  }

  it('retains the current balance or an explicit sign-out when bootstrap returns late', async () => {
    for (const cleared of [false, true]) {
      const live = createPreviewIpc(latest)
      await live.saveApiToken('pst-fixture')
      const initial = { ...await live.getBootstrapState(), account: opus }
      let resolve!: (value: typeof initial) => void
      const pending = new Promise<typeof initial>((done) => { resolve = done })
      const client = { ...live, preview: false, getBootstrapState: () => pending }
      const { unmount } = render(<App client={client} />)
      await act(async () => {
        if (cleared) await live.clearApiToken()
        else await live.refreshAccountState()
        resolve(initial)
      })
      const meter = await screen.findByRole('button', { name: /付费点数.*Anlas.*V5 免费电量/ })
      expect(meter).toHaveTextContent(cleared ? '— Anlas' : '12 Anlas')
      expect(meter).not.toHaveTextContent('1,065')
      unmount()
    }
  })

  it.each(['resolve', 'reject'])('does not let a late manual %s replace a newer worker event', async (outcome) => {
    const live = createPreviewIpc(latest)
    await live.saveApiToken('pst-fixture')
    const initial = { ...await live.getBootstrapState(), account: opus }
    let finish!: () => void
    const reply = new Promise<AccountState>((resolve, reject) => {
      finish = () => outcome === 'resolve' ? resolve(opus) : reject({ code: 'Network' })
    })
    const client = { ...live, preview: false, getBootstrapState: async () => initial, refreshAccountState: () => reply }
    render(<App client={client} />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '刷新账户' }))
    await act(async () => { await live.refreshAccountState() })
    await act(async () => finish())
    expect(screen.getByRole('button', { name: /付费点数.*Anlas.*V5 免费电量/ })).toHaveTextContent('12 Anlas')
    expect(screen.getByRole('button', { name: /V5 免费电量.*0%/ })).toBeVisible()
    expect(screen.queryByText('上次余额')).toBeNull()
  })

  it('reads the queue without waiting for an account refresh and preserves a newer live value', async () => {
    const live = createPreviewIpc(latest)
    await live.saveApiToken('pst-fixture')
    let resolve!: (a: AccountState) => void
    const reply = new Promise<AccountState>((done) => { resolve = done })
    const client = { ...live, preview: false, refreshAccountState: () => reply }
    const queue = vi.spyOn(client, 'listQueue')
    render(<App client={client} />)
    await waitFor(() => expect(queue).toHaveBeenCalledTimes(1))
    await act(async () => {
      await live.refreshAccountState()
      resolve(opus)
    })
    expect(screen.getByRole('button', { name: /付费点数.*Anlas.*V5 免费电量/ })).toHaveTextContent('12 Anlas')
  })
})
