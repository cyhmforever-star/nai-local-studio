import { useEffect, useRef, useState } from 'react'
import { ArrowDownToLine, Check, RefreshCw } from 'lucide-react'
import { version } from '../../package.json'
import type { UpdateController } from '../lib/useAppUpdate'
import type { UpdateProgress } from '../types/domain'
import { QueueReadNotice, type QueueView } from './QueuePanel'

interface Props {
  update: UpdateController
  queue: QueueView
  preview: boolean
  busy: boolean
  tokenDraft: boolean
  hasTokenDraft: () => boolean
}

function Progress({ progress }: { progress: UpdateProgress }) {
  const { stage, downloaded, total } = progress
  const percent = total && total > 0 ? Math.min(100, Math.floor(downloaded / total * 100)) : undefined
  return (
    <div className="update-progress">
      <p id="update-stage" role="status">
        {stage === 'downloading' ? '正在下载更新' : stage === 'installing' ? '正在安装更新' : '正在重启应用'}，请勿关闭应用。
      </p>
      {stage === 'downloading' && (
        <>
          <progress aria-label="下载进度" value={percent} max={100} />
          <p className="vault-hint">
            已下载 {downloaded.toLocaleString('zh-CN')} 字节 · {percent === undefined ? '总大小未知' : `${percent}%`}
          </p>
        </>
      )}
    </div>
  )
}

export function UpdatePanel({ update, queue, preview, busy, tokenDraft, hasTokenDraft }: Props) {
  const { state, checking, locked } = update
  const panel = useRef<HTMLElement>(null)
  const [progress, setProgress] = useState<UpdateProgress>({ stage: 'downloading', downloaded: 0, total: null })
  const active = queue.status === 'ready' && queue.rows.some(({ status }) => status === 'Running' || status === 'Pending')
  const paused = queue.rows.some(({ status }) => status === 'Paused')
  const uncertain = queue.rows.some(({ status }) => status === 'MaybeProcessed')
  const blocked = preview || busy || tokenDraft || queue.status !== 'ready' || active

  useEffect(() => {
    // Reveal the new controls in short windows without stealing focus from
    // someone who started editing another setting during a check.
    const section = panel.current
    if (!section || checking || state.phase === 'idle') return
    if (locked || document.activeElement === document.body) section.focus()
    if (section.contains(document.activeElement)) section.scrollIntoView?.({ block: 'nearest' })
  }, [state.phase, checking, locked])

  function install() {
    if (blocked || hasTokenDraft()) return
    setProgress({ stage: 'downloading', downloaded: 0, total: null })
    void update.install(setProgress)
  }

  return (
    <section className="vault-section update-panel" aria-labelledby="update-title" ref={panel} tabIndex={-1}
      aria-describedby={locked ? 'update-stage' : undefined}>
      <div className="vault-heading">
        <div>
          <h3 id="update-title"><ArrowDownToLine /> 应用更新</h3>
          <span className="vault-version">NAI Local Studio v{version}</span>
        </div>
        {!locked && (
          <button type="button" className="outline sm" disabled={preview || checking || busy}
            onClick={() => void update.check()}>
            <RefreshCw />{checking ? '正在检查…' : state.phase === 'error' ? '重试检查' : '检查更新'}
          </button>
        )}
      </div>
      {preview && <p className="vault-hint">仅桌面版可检查和安装更新。</p>}
      <div className="update-result" role="status">
        {state.phase === 'discarding' && <span>正在等待上次检查结束…</span>}
        {state.phase === 'current' && <span className="vault-saved"><Check />已是最新版本</span>}
        {state.phase === 'available' && <strong>发现新版本 v{state.release.version}</strong>}
      </div>
      {state.phase === 'error' && <p className="message" role="alert">{state.message}</p>}
      {state.phase === 'available' && (
        <>
          <div className="update-notes" role="region" aria-label="更新说明" tabIndex={0}>
            {state.release.notes.trim() || '此版本暂无更新说明。'}
          </div>
          <div className="update-actions">
            <div id="update-warning" className="vault-warning" aria-live="polite">
              <p>安装后将自动重启，未保存的工作会丢失。请先保存。</p>
              <QueueReadNotice queue={queue} forUpdate />
              {active && (
                <>
                  <p>生成队列有运行中或等待中的任务，结束后才能更新。</p>
                  <button type="button" className="outline sm" onClick={queue.read}>
                    <RefreshCw /> 刷新队列
                  </button>
                </>
              )}
              {paused && <p>队列有已暂停的任务，更新不会自动继续。</p>}
              {uncertain && <p>有任务可能已计费，请先核对，更新不会自动重发。</p>}
              {tokenDraft && <p>令牌尚未保存，请先保存或清空输入框。</p>}
            </div>
            <button type="button" className="primary" aria-describedby="update-warning"
              disabled={blocked} onClick={install}><ArrowDownToLine />一键更新</button>
          </div>
        </>
      )}
      {locked && <Progress progress={state.phase === 'restarting' ? { ...progress, stage: 'restarting' } : progress} />}
    </section>
  )
}
