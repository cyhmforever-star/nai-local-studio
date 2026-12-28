import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  Check, ChevronDown, FolderOpen, KeyRound, LockKeyhole, RefreshCw, SlidersHorizontal, Trash2, X,
} from 'lucide-react'
import type { BootstrapState, ModelId, StudioSettings } from '../types/domain'
import type { UpdateController } from '../lib/useAppUpdate'
import { MODEL_OPTIONS, modelDisplayName } from '../lib/recipe'
import type { QueueView } from './QueuePanel'
import { UpdatePanel } from './UpdatePanel'

type Preferences = Pick<StudioSettings, 'defaultModel' | 'streamPreviews' | 'requestIntervalMs'>

interface Props {
  state: BootstrapState
  queue: QueueView
  update: UpdateController
  busy: boolean
  preview: boolean
  error: string
  onSave: (token: string) => void
  onClear: () => void
  onRefresh: () => void
  onDirectory: (path?: string) => void
  onPreferences: (changes: Partial<Preferences>) => void
  onClose: () => void
}

const startupModels = MODEL_OPTIONS.flatMap<ModelId>(({ id }) =>
  id === 'nai-diffusion-5-full' ? [id, 'nai-diffusion-5-full-medium'] : [id],
)
const intervals = [1500, 3000, 5000, 10000]

function GenerationPreferences({ settings, onPreferences, busy, preview }:
  { settings: Preferences } & Pick<Props, 'onPreferences' | 'busy' | 'preview'>) {
  return (
    <details className="vault-preferences">
      <summary>
        <SlidersHorizontal /> <span>生成偏好</span> <ChevronDown className="vault-expander" />
      </summary>
      <p className="vault-hint" id="preferences-hint">
        {preview ? '浏览器仅演示保存启动模型，刷新后重置。队列间隔与实时预览仅在桌面版可调。'
          : '修改后自动保存。下次启动时使用所选模型，队列间隔与实时预览适用于后续生成。'}
      </p>
      <div className="vault-preference-fields">
        <label htmlFor="startup-model">启动模型</label>
        <select id="startup-model" value={settings.defaultModel} disabled={busy}
          aria-describedby="preferences-hint"
          onChange={(e) => onPreferences({ defaultModel: e.target.value as ModelId })}>
          {startupModels.map((id) => (
            <option key={id} value={id}>
              {id === 'nai-diffusion-5-full' ? 'V5 Full (High)' : modelDisplayName(id)}
            </option>
          ))}
        </select>
        <label htmlFor="request-interval">队列间隔</label>
        <select id="request-interval" value={settings.requestIntervalMs} disabled={busy || preview}
          onChange={(e) => onPreferences({ requestIntervalMs: Number(e.target.value) })}>
          {!intervals.includes(settings.requestIntervalMs) && (
            <option value={settings.requestIntervalMs}>{settings.requestIntervalMs} 毫秒（原有设置）</option>
          )}
          {intervals.map((ms) => (
            <option key={ms} value={ms}>{ms / 1000} 秒{ms === 1500 && '（默认）'}</option>
          ))}
        </select>
        <label htmlFor="stream-previews">实时去噪预览</label>
        <input id="stream-previews" type="checkbox" disabled={busy || preview}
          checked={settings.streamPreviews} onChange={(e) => onPreferences({ streamPreviews: e.target.checked })} />
      </div>
    </details>
  )
}

function ArchiveField({ saved, busy, preview, onDirectory }:
  { saved: string } & Pick<Props, 'busy' | 'preview' | 'onDirectory'>) {
  const [draft, setDraft] = useState(saved)
  const path = draft.trim()

  function saveDirectory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || (preview && path === saved)) return
    if (preview) setDraft(path)
    onDirectory(preview ? path : undefined)
  }

  return (
    <form className="vault-section" onSubmit={saveDirectory}>
      <div className="vault-heading">
        <label htmlFor="archive"><FolderOpen /> PNG 归档目录</label>
        {!preview && saved && (
          <button type="button" className="text-button" disabled={busy} onClick={() => onDirectory('')}>
            使用默认目录
          </button>
        )}
      </div>
      <div className="vault-input-row">
        <input id="archive" readOnly={!preview} placeholder={preview ? '输入预览目录' : '默认目录 · 应用数据目录下的 archive'}
          value={preview ? draft : saved} disabled={busy} aria-describedby="archive-hint"
          title={saved || undefined} onChange={(e) => setDraft(e.target.value)} />
        <button type="submit" className="outline" disabled={busy || (preview && path === saved)}>
          {preview ? '保存目录' : '选择目录'}
        </button>
      </div>
      <p className="vault-hint" id="archive-hint">
        {preview ? '预览目录仅在当前页面保留，不会写入本地文件。'
          : 'PNG 保留生成参数。切换目录会更改图库位置，原文件留在原处。'}
      </p>
    </form>
  )
}

export function VaultModal({
  state, queue, update, busy, preview, error, onSave, onClear, onRefresh, onDirectory, onPreferences, onClose,
}: Props) {
  const { token, account, settings } = state
  const dialog = useRef<HTMLDialogElement>(null)
  const tokenInput = useRef<HTMLInputElement>(null)
  const [tokenDraft, setTokenDraft] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)

  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  useEffect(() => {
    if (!token.hasToken) tokenInput.current?.focus()
  }, [token.hasToken])

  // Keep only a dirty bit in React. The updater checks the DOM for silent autofill too.
  function hasTokenDraft() {
    const dirty = Boolean(tokenInput.current?.value)
    setTokenDraft(dirty)
    return dirty
  }

  function resetTokenInput() {
    tokenInput.current!.value = ''
    setTokenDraft(false)
    setConfirmClear(false)
  }

  function saveToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || confirmClear) return
    const value = tokenInput.current!.value.trim()
    resetTokenInput()
    onSave(value)
  }

  function clearToken() {
    resetTokenInput()
    onClear()
  }

  return (
    <dialog ref={dialog} className="vault-dialog" aria-labelledby="vault-heading"
      onKeyDown={(e) => { if (update.locked && e.key === 'Escape') e.preventDefault() }}
      onCancel={(e) => {
        e.preventDefault()
        if (update.locked) return
        if (confirmClear) setConfirmClear(false)
        else onClose()
      }}
      onClick={(e) => { if (!update.locked && e.target === dialog.current) onClose() }}>
      <header className="vault-header">
        <h2 id="vault-heading">令牌与设置</h2>
        {busy && !update.locked && <span role="status">正在处理…</span>}
        <button type="button" className="icon-button" disabled={update.locked} onClick={onClose} aria-label="关闭设置"><X /></button>
      </header>
      {error && <p className="message vault-error" role="alert">{error}</p>}
      <div className="vault-content">
        <form className="vault-section" onSubmit={saveToken}>
          <div className="vault-heading">
            <label htmlFor="token"><KeyRound /> NovelAI API 令牌</label>
            {token.hasToken && (
              <span className="vault-saved"><Check /> {preview ? '已模拟保存' : '已保存'} {token.maskedToken}</span>
            )}
          </div>
          <div className="vault-input-row">
            <input type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
              ref={tokenInput} id="token" required disabled={busy || confirmClear} onChange={hasTokenDraft}
              aria-describedby="vault-hint" placeholder={preview ? '测试示例 pst-demo' : token.hasToken ? '输入新令牌以替换' : 'pst-…'} />
            <button className="primary" disabled={busy || confirmClear} type="submit">
              {token.hasToken ? '更新令牌' : '保存令牌'}
            </button>
          </div>
          <p className={preview ? 'vault-hint vault-warning' : 'vault-hint'} id="vault-hint">
            <LockKeyhole />{preview ? '预览仅在本页模拟保存，请勿输入真实令牌。'
              : '在 NovelAI 账户设置中获取持久令牌。令牌只保存在系统凭据库中。'}
          </p>
          {!preview && queue.rows.some((item) => item.status === 'Pending') && (
            <p className="vault-warning">修改或清除令牌会暂停尚未发送的任务。</p>
          )}
          {token.hasToken && (
            <div className="vault-actions">
              {confirmClear ? (
                <>
                  <span id="vault-clear-prompt" role="status">从本机移除令牌{tokenDraft ? '并清空输入框' : ''}？</span>
                  <button type="button" className="vault-danger" aria-describedby="vault-clear-prompt"
                    disabled={busy} onClick={clearToken}>确认清除</button>
                </>
              ) : (
                <>
                  <button type="button" className="outline sm" disabled={busy} onClick={onRefresh}>
                    <RefreshCw />{account ? '刷新订阅' : '测试连接'}
                  </button>
                  {account?.stale ? <span className="vault-warning">余额待更新</span>
                    : account && <span className="vault-saved"><Check /> 已连接</span>}
                </>
              )}
              {/* A second click at the same position cancels instead of removing the credential. */}
              <button type="button" className={confirmClear ? 'vault-clear-toggle outline sm' : 'vault-clear-toggle vault-danger'}
                disabled={busy} onClick={() => setConfirmClear(!confirmClear)}>
                {confirmClear ? '取消' : <><Trash2 /> 清除令牌</>}
              </button>
            </div>
          )}
        </form>
        <ArchiveField saved={settings.archiveDir} preview={preview}
          busy={busy} onDirectory={onDirectory} />
        <GenerationPreferences settings={settings} onPreferences={onPreferences} busy={busy} preview={preview} />
        <UpdatePanel update={update} queue={queue} preview={preview} busy={busy}
          tokenDraft={tokenDraft} hasTokenDraft={hasTokenDraft} />
      </div>
    </dialog>
  )
}
