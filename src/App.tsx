import { useEffect, useState } from 'react'
import { ArrowRight, FolderOpen, KeyRound, Monitor, RefreshCw } from 'lucide-react'
import { Topbar, type View } from './components/Topbar'
import { VaultModal } from './components/VaultModal'
import { errorMessage, ipc, type StudioIpc } from './lib/ipc'
import type { BootstrapState, StudioSettings } from './types/domain'

type Operation = 'token' | 'refresh' | 'settings'

export default function App({ client = ipc }: { client?: StudioIpc }) {
  const [state, setState] = useState<BootstrapState | null>(null)
  const [view, setView] = useState<View>('workbench')
  const [modal, setModal] = useState(false)
  const [operation, setOperation] = useState<Operation | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  function patch(changes: Partial<BootstrapState>) {
    setState((current) => current && { ...current, ...changes })
  }

  useEffect(() => {
    let active = true
    const listening = client.listen('AccountUpdated', (account) => {
      if (active) patch({ account })
    }).catch(() => {
      if (active) setError('无法监听账户变化，请手动刷新订阅。')
    })
    async function load() {
      setError('')
      try {
        const initial = await client.getBootstrapState()
        if (!active) return
        setState(initial)
        if (initial.token.hasToken && !initial.account && !client.preview) {
          setOperation('refresh')
          const account = await client.refreshAccountState()
          if (active) patch({ account })
        }
      } catch (reason) {
        if (active) setError(errorMessage(reason))
      } finally {
        if (active) setOperation(null)
      }
    }
    void load()
    return () => {
      active = false
      void listening.then((stop) => stop?.())
    }
  }, [client, attempt])

  async function run(kind: Operation, task: () => Promise<void>) {
    if (operation) return
    setError('')
    setOperation(kind)
    try {
      await task()
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setOperation(null)
    }
  }

  async function refresh() {
    setOperation('refresh')
    patch({ account: null })
    const account = await client.refreshAccountState()
    patch({ account })
  }

  function saveToken(value: string) {
    void run('token', async () => {
      const token = await client.saveApiToken(value)
      patch({ token, account: null })
      if (!client.preview) await refresh()
    })
  }

  function clearToken() {
    void run('token', async () => {
      const token = await client.clearApiToken()
      patch({ token, account: null })
    })
  }

  async function update(settings: StudioSettings) {
    patch({ settings: await client.updateSettings(settings) })
  }

  function directory(path?: string) {
    if (client.preview && path === undefined) {
      setModal(true)
      return
    }
    void run('settings', async () => {
      const archiveDir = path ?? await client.chooseArchiveDirectory()
      if (state && archiveDir !== null) await update({ ...state.settings, archiveDir })
    })
  }

  if (!state) {
    return (
      <main className="loading">
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button type="button" className="outline" onClick={() => setAttempt(attempt + 1)}>重试</button>
          </>
        ) : <p role="status">正在读取本机设置…</p>}
      </main>
    )
  }

  const { account, token, settings } = state
  const busy = operation !== null
  const showSettings = () => setModal(true)
  const refreshAccount = () => void run('refresh', refresh)
  const gallery = view === 'gallery'
  let accountSummary = '添加持久 API 令牌，查看你的订阅、Anlas 余额与 V5 可用电量。'
  if (account) {
    const tier = account.isOpus ? 'Opus' : `Tier ${account.tier}`
    accountSummary = `${tier} · 当前余额 ${account.anlasBalance.toLocaleString('en-US')} Anlas`
  } else if (token.hasToken) {
    accountSummary = client.preview
      ? '已模拟保存。请在桌面应用中验证订阅和可用余额。'
      : '令牌已保存。验证连接以更新订阅和可用余额。'
  }

  return (
    <div className="studio">
      <Topbar state={state} busy={busy} refreshing={operation === 'refresh'}
        view={view} onView={setView} onSettings={showSettings}
        onToggleGuardrail={() => void run('settings', () =>
          update({ ...settings, anlasGuardrailEnabled: !settings.anlasGuardrailEnabled }),
        )} />
      <main>
        <div className="workspace">
          <section className="welcome">
            <div className="scene">
              {gallery ? (
                <>
                  <h1>本地图库</h1>
                  <p>{settings.archiveDir ? '图库索引尚未启用。可在归档目录中浏览 PNG 原图。'
                    : '先选择本地文件夹，作为 PNG 原图的归档位置。'}</p>
                  <button type="button" className="primary" onClick={() => directory()} disabled={busy}>
                    <FolderOpen />{settings.archiveDir ? '更改归档目录' : '选择归档目录'}
                  </button>
                </>
              ) : (
                <>
                  <h1>{account ? '已连接 NovelAI' : '连接 NovelAI'}</h1>
                  <p>{accountSummary}</p>
                  {account ? (
                    <button type="button" className="primary" onClick={refreshAccount} disabled={busy}>
                      <RefreshCw /> 刷新账户
                    </button>
                  ) : (
                    <button type="button" className="primary" onClick={showSettings}>
                      <KeyRound />{token.hasToken ? '管理令牌' : '添加 API 令牌'}
                    </button>
                  )}
                </>
              )}
            </div>
            <div className="archive-summary">
              <span className="folder-tile"><FolderOpen /></span>
              <div>
                <h2>PNG 归档目录</h2>
                <p title={settings.archiveDir}>{settings.archiveDir || '尚未选择本地文件夹'}</p>
              </div>
              <button type="button" className="text-button" onClick={gallery ? showSettings : () => directory()} disabled={busy}>
                {gallery ? '打开设置' : settings.archiveDir ? '更改目录' : '选择目录'} <ArrowRight />
              </button>
            </div>
          </section>
          {error && !modal && <p className="message" role="alert">{error}</p>}
        </div>
      </main>
      {client.preview && (
        <footer className="preview-note">
          <Monitor /> 浏览器预览 · 设置仅在当前页面生效，请勿输入真实令牌
        </footer>
      )}
      {modal && (
        <VaultModal state={state} preview={client.preview} busy={busy} error={error}
          onClose={() => { setModal(false); setError('') }} onSave={saveToken}
          onClear={clearToken} onRefresh={refreshAccount} onDirectory={directory} />
      )}
    </div>
  )
}
