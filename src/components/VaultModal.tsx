import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Check, FolderOpen, KeyRound, LockKeyhole, RefreshCw, Trash2, X } from 'lucide-react'
import { version } from '../../package.json'
import type { BootstrapState } from '../types/domain'

interface Props {
  state: BootstrapState
  busy: boolean
  preview: boolean
  error: string
  onSave: (token: string) => void
  onClear: () => void
  onRefresh: () => void
  onDirectory: (path?: string) => void
  onClose: () => void
}

export function VaultModal({
  state, busy, preview, error, onSave, onClear, onRefresh, onDirectory, onClose,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const tokenInput = useRef<HTMLInputElement>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [directory, setDirectory] = useState(state.settings.archiveDir)
  const { token, account } = state

  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    if (!token.hasToken) tokenInput.current?.focus()
    return () => element.close()
  }, [token.hasToken])

  function saveToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const input = tokenInput.current!
    const value = input.value.trim()
    input.value = ''
    setConfirmClear(false)
    onSave(value)
  }

  return (
    <dialog ref={dialog} aria-labelledby="vault-heading" onCancel={onClose}
      onClick={(e) => { if (e.target === dialog.current) onClose() }}>
      <div className="modal-body">
        <header>
          <h2 id="vault-heading">令牌与设置</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭设置"><X /></button>
        </header>
        <form onSubmit={saveToken}>
          <div className="field-heading">
            <label htmlFor="token"><KeyRound /> NovelAI API 令牌</label>
            {token.hasToken && <span className="saved"><Check /> {preview ? '已模拟保存' : '已保存'} {token.maskedToken}</span>}
          </div>
          <div className="input-row">
            <input type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
              ref={tokenInput} id="token" required disabled={busy}
              aria-describedby="vault-hint" placeholder={token.hasToken ? '输入新令牌以替换' : 'pst-…'} />
            <button className="primary" disabled={busy} type="submit">
              {token.hasToken ? '更新令牌' : '保存令牌'}
            </button>
          </div>
          <p className="hint" id="vault-hint">
            <LockKeyhole />{preview ? '预览仅在本页模拟保存，请勿输入真实令牌。'
              : '在 NovelAI 账户设置中获取持久令牌。令牌只保存在系统凭据库中。'}
          </p>
        </form>
        {token.hasToken && (
          <div className="token-actions">
            {confirmClear ? (
              <>
                <span>从本机移除令牌？</span>
                <button type="button" onClick={() => setConfirmClear(false)}>取消</button>
                <button type="button" className="danger" disabled={busy}
                  onClick={() => { setConfirmClear(false); onClear() }}>确认清除</button>
              </>
            ) : (
              <>
                <button type="button" className="outline" disabled={busy} onClick={onRefresh}>
                  <RefreshCw />{account ? '刷新订阅' : '测试连接'}
                </button>
                {account?.stale ? <span className="stale">余额待更新</span> : account && <span className="saved"><Check /> 已连接</span>}
                <button type="button" className="danger" disabled={busy} onClick={() => setConfirmClear(true)}>
                  <Trash2 /> 清除令牌
                </button>
              </>
            )}
          </div>
        )}
        <section className="archive-field">
          <div className="field-heading">
            <label htmlFor="archive"><FolderOpen /> PNG 归档目录</label>
          </div>
          <div className="input-row">
            <input id="archive" readOnly={!preview} placeholder={preview ? '输入预览目录' : '未选择目录'}
              value={preview ? directory : state.settings.archiveDir} disabled={busy}
              title={state.settings.archiveDir} onChange={(e) => setDirectory(e.target.value)} />
            <button type="button" className="outline" disabled={busy || (preview && directory === state.settings.archiveDir)}
              onClick={() => onDirectory(preview ? directory.trim() : undefined)}>
              {preview ? '保存目录' : '选择目录'}
            </button>
          </div>
          <p className="hint">生成的 PNG 将保留原始元数据，可直接在本地文件夹中查看。</p>
        </section>
        {error && <p className="message" role="alert">{error}</p>}
        <footer>
          <span className="muted-caption">NAI Local Studio v{version}</span>
          <span aria-live="polite">{busy ? '正在处理…' : ''}</span>
          <button type="button" className="outline" onClick={onClose}>完成</button>
        </footer>
      </div>
    </dialog>
  )
}
