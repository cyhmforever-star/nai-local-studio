import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import type {
  AccountState, BootstrapState, StudioError, StudioEvents, StudioSettings, TokenStatus,
} from '../types/domain'

export interface StudioIpc {
  readonly preview: boolean
  getBootstrapState(): Promise<BootstrapState>
  saveApiToken(token: string): Promise<TokenStatus>
  clearApiToken(): Promise<TokenStatus>
  refreshAccountState(): Promise<AccountState>
  updateSettings(settings: StudioSettings): Promise<StudioSettings>
  chooseArchiveDirectory(): Promise<string | null>
  listen<K extends keyof StudioEvents>(
    event: K,
    handler: (payload: StudioEvents[K]) => void,
  ): Promise<UnlistenFn>
}

const desktop: StudioIpc = {
  preview: false,
  getBootstrapState: () => invoke('get_bootstrap_state'),
  saveApiToken: (token) => invoke('save_api_token', { token }),
  clearApiToken: () => invoke('clear_api_token'),
  refreshAccountState: () => invoke('refresh_account_state'),
  updateSettings: (settings) => invoke('update_settings', { settings }),
  chooseArchiveDirectory: () => open({
    directory: true,
    multiple: false,
    title: '选择 PNG 归档目录',
  }),
  listen: (event, handler) => listen<StudioEvents[typeof event]>(event, ({ payload }) => handler(payload)),
}

// Preview sessions keep only the presence flag. Never retain or send a token,
// and never invent a balance when there is no explicit test fixture.
export function createPreviewIpc(subscription?: AccountState): StudioIpc {
  const events = new EventTarget()
  let settings: StudioSettings = {
    archiveDir: '',
    anlasGuardrailEnabled: true,
    defaultModel: 'nai-diffusion-5-full',
    streamPreviews: true,
    requestIntervalMs: 1500,
  }
  let hasToken = false
  let account: AccountState | null = null
  const status = () => ({ hasToken, maskedToken: hasToken ? 'pst-••••' : null })
  function setAccount(value: AccountState | null) {
    account = value
    events.dispatchEvent(new CustomEvent('AccountUpdated', { detail: value }))
  }

  return {
    preview: true,
    async getBootstrapState() {
      return { settings: { ...settings }, token: status(), account }
    },
    async saveApiToken(token) {
      if (!/^pst-[!-~]+$/.test(token.trim())) throw { code: 'InvalidToken' } satisfies StudioError
      hasToken = true
      setAccount(null)
      return status()
    },
    async clearApiToken() {
      hasToken = false
      setAccount(null)
      return status()
    },
    async refreshAccountState() {
      if (!hasToken) throw { code: 'MissingToken' } satisfies StudioError
      if (!subscription) throw { code: 'PreviewOnly' } satisfies StudioError
      setAccount(subscription)
      return subscription
    },
    async updateSettings(next) {
      if (next.archiveDir.includes('pst-')) throw { code: 'InvalidArchiveDirectory' } satisfies StudioError
      settings = { ...next }
      return { ...settings }
    },
    async chooseArchiveDirectory() {
      // The browser preview offers a text field instead of a native picker.
      return null
    },
    async listen(event, handler) {
      const receive = (e: Event) => handler((e as CustomEvent).detail)
      events.addEventListener(event, receive)
      return () => events.removeEventListener(event, receive)
    },
  }
}

export function createStudioIpc(): StudioIpc {
  if (typeof window === 'undefined') return createPreviewIpc()
  const host = window as Window & { __TAURI_INTERNALS__?: { invoke?: unknown } }
  return typeof host.__TAURI_INTERNALS__?.invoke === 'function' ? desktop : createPreviewIpc()
}

export const ipc = createStudioIpc()

// Do not render native exceptions or remote bodies (they may contain sensitive input).
export function errorMessage(error: unknown): string {
  switch ((error as StudioError | null)?.code) {
    case 'MissingToken': return '请先添加 API 令牌。'
    case 'InvalidToken': return '请输入以 pst- 开头的完整令牌，不能包含空格。'
    case 'VaultUnavailable': return '无法访问系统凭据库，请解锁后重试。'
    case 'AccountChanged': return '令牌已更换，请重新验证连接。'
    case 'Database': return '无法读写本地设置，请检查磁盘和访问权限。'
    case 'InvalidArchiveDirectory': return '请选择有效的本地文件夹。'
    case 'Unauthorized': return 'NovelAI 拒绝了此令牌，请更新令牌后再试。'
    case 'Network': return '无法连接到 NovelAI，请检查网络后再试。'
    case 'InvalidSubscription': return '无法读取订阅信息，请稍后重试。'
    case 'HttpStatus': return 'NovelAI 服务暂时不可用，请稍后刷新。'
    case 'RateLimited': return '请求过于频繁，请稍后重试。'
    case 'InsufficientAnlas': return 'Anlas 余额不足，无法完成此次请求。'
    case 'Validation': return `参数校验未通过：${(error as { data: string }).data}`
    case 'Protocol': return `协议解析失败：${(error as { data: string }).data}`
    case 'NoMetadata': return '未在该图片中检测到 NovelAI 生成元数据。'
    case 'NotFound': return '未找到请求的目标资源。'
    case 'Io': return '本地文件读写失败，请检查目录权限与磁盘空间。'
    case 'MaybeProcessed': return '连接在服务端响应前中断，请求可能已扣费，已停止自动重试。'
    case 'PreviewOnly': return '浏览器预览无法验证订阅，请在桌面应用中连接。'
    default: return '操作未完成，请重试。'
  }
}
