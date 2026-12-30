import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowRight, CircleAlert, History, ImageOff, Loader2, MessageSquareText, RefreshCw,
  ShieldCheck, SlidersHorizontal, WandSparkles, X,
} from 'lucide-react'
import { errorMessage, type StudioIpc } from '../lib/ipc'
import { modelDisplayName } from '../lib/recipe'
import { useRetouchAssistant } from '../lib/useRetouchAssistant'
import { isLocal, useRetouchDraft } from '../lib/useRetouchDraft'
import { useRetouchSubmission } from '../lib/useRetouchSubmission'
import type { AccountState, ArchiveEntry, QueueRow } from '../types/domain'
import type { AssistantPlan } from '../types/retouch'
import { GuardrailModal } from './GuardrailModal'
import { RetouchMask } from './RetouchMask'
import { RetouchStudioAssistant } from './RetouchStudioAssistant'
import { RetouchStudioHistory } from './RetouchStudioHistory'
import { actionName, RetouchStudioTools, RetouchSubmit } from './RetouchStudioTools'
import '../styles/retouchStudio.css'

interface Props {
  initial: ArchiveEntry | null
  client: StudioIpc
  queue: QueueRow[]
  account: AccountState | null
  guardrail: boolean
  onClose: () => void
  onGalleryChange: (deleted?: string[]) => void
  onQueueChange: () => void
}

type Panel = 'assistant' | 'tools' | 'history'

const panels = [
  ['assistant', '修图助手', MessageSquareText, '用中文讨论改法，查看和选择助手的建议。'],
  ['tools', '微调工具', SlidersHorizontal, '选择工具、填写提示词，并核对费用。'],
  ['history', '微调历史', History, '比较版本、继续修改、加入主图库或删除微调图像。'],
] as const

function useSource(client: StudioIpc, id: string) {
  const [attempt, setAttempt] = useState(0)
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    void client.readArchivedImageDataUrl(id).then((result) => {
      if (!active) return
      if (result) setUrl(result)
      else setError('没有读到这张图，请检查原文件。')
    }).catch((err) => { if (active) setError(errorMessage(err)) })
    return () => { active = false }
  }, [client, id, attempt])
  return {
    url, error, retry: () => { setUrl(''); setError(''); setAttempt((n) => n + 1) },
  }
}

function JobNotice({ row, busy, onHistory, onDismiss }: {
  row: QueueRow, busy: boolean, onHistory: () => void, onDismiss: () => void
}) {
  const saved = row.archivedImageIds.length
  const local = 'localRetryOnly' in row && row.localRetryOnly
  const notice = {
    Pending: '已提交到微调队列，完成后会自动保存到微调历史。',
    Running: '微调正在执行，完成后会自动保存到微调历史。',
    Paused: '微调已暂停，可到生成队列核对后继续。',
    Completed: saved ? '微调完成，已收到 ' + saved + ' 张并保存到微调历史。' : '微调已完成，正在整理结果。',
    Cancelled: '微调已取消。已发出的请求仍可能扣费。',
    Failed: '本次微调失败，请到生成队列核对。',
    MaybeProcessed: local ? '已收图，请到生成队列仅重试本地归档。'
      : '请求可能已扣费，已停止重发。请核对收图与余额。',
  }
  return (
    <div className={`rt-job rt-row rt-job-${row.status.toLowerCase()}`} role="status" aria-live="polite">
      <div className="rt-job-copy">
        <strong>{row.status === 'Completed' ? '微调完成' : row.status === 'Failed' ? '微调未完成' : '微调状态'}</strong>
        <span>{notice[row.status]}{row.error && ' ' + row.error}</span>
      </div>
      {!!saved && (
        <button type="button" className="text-button" data-help="打开微调历史查看收到的图片，保留当前编辑。"
          disabled={busy} onClick={onHistory}>查看结果 <ArrowRight /></button>
      )}
      {row.status === 'Completed' && !saved && (
        <button type="button" className="text-button" data-help="打开微调历史核对本次任务的归档状态。"
          disabled={busy} onClick={onHistory}>打开微调历史 <ArrowRight /></button>
      )}
      <button type="button" className="icon-btn-sm" aria-label="收起微调进度" data-help="收起进度提示，队列任务继续保留。"
        onClick={onDismiss}><X /></button>
    </div>
  )
}

function Editor({ client, source, account, guardrail, panel, onPanel, onAccepted, onBusy }: {
  client: StudioIpc
  source: ArchiveEntry
  account: AccountState | null
  guardrail: boolean
  panel: Panel
  onPanel: (panel: Panel) => void
  onAccepted: (row: QueueRow) => void
  onBusy: (busy: boolean) => void
}) {
  const media = useSource(client, source.id)
  const editor = useRetouchDraft(source)
  const { draft, fields } = editor
  const assistant = useRetouchAssistant(client.retouch, source.id, fields.selection)
  const [applied, setApplied] = useState<AssistantPlan | null>(null)
  const submission = useRetouchSubmission({
    ipc: client.retouch, draft, account, guardrail, usePaid: editor.billingMode === 'paid',
    ready: Boolean(media.url) && !editor.issue,
    onAccepted: (row) => {
      editor.renew()
      onAccepted(row)
    },
  })
  useLayoutEffect(() => { onBusy(submission.busy) }, [submission.busy, onBusy])
  const local = isLocal(draft.tool)
  const toolName = actionName(draft)
  const notice = assistant.busy === 'locate' ? '正在识别，原有选区仍可手动调整。'
    : assistant.error ? '助手未能完成请求，可手动编辑或在助手中重新分析。' : assistant.notice

  return (
    <div className="rt-body" hidden={panel === 'history'}>
      <section className="rt-stage" aria-label="微调画布" inert={submission.busy}>
        <header className="rt-row">
          <h3>{toolName}</h3>
          <span className={'status-tag ' + (local && !draft.blend ? 'mint' : 'gold')}>
            {local && !draft.blend && <ShieldCheck />}
            {local ? draft.blend ? '自然融合' : '严格保护' : '影响整图'}
          </span>
          <span className="mono-readout">{source.width} × {source.height}</span>
        </header>
        {!media.url ? (
          <div className="rt-empty">
            {media.error ? <>
              <ImageOff /><p role="alert">{media.error}</p>
              <button type="button" className="outline sm" onClick={media.retry}
                data-help="重新从本机归档读取起点图片。"><RefreshCw />重新读取</button>
            </> : <p role="status"><Loader2 className="spin" /> 正在读取作品…</p>}
          </div>
        ) : (
          <>
            {/* The display changes, but the editor retains undo, brush layers and protection. */}
            <div hidden={!local} className="rt-canvas">
              <RetouchMask imageId={source.id} src={media.url} width={source.width} height={source.height}
                focus={fields.tool === 'focus'} blend={fields.blend} selection={fields.selection}
                onChange={(selection) => editor.update({ selection })}
                suggestion={assistant.suggestion} onLocate={assistant.locate} onShapeEdit={assistant.onShapeEdit}
                locateDisabled={!assistant.ready}
                locateReason={assistant.enabled ? '请先在修图助手中完成分析。' : '请先启用修图助手。'} />
            </div>
            {!local && <div className="rt-canvas rt-whole"><img src={media.url} alt="整图微调起点" /></div>}
          </>
        )}
        {notice && local && (
          <p className="rt-canvas-note" role="status"><CircleAlert />{notice}</p>
        )}
      </section>
      <aside className="rt-inspector" aria-label="微调设置" inert={submission.busy}>
        {panel === 'assistant' && (
          <RetouchStudioAssistant assistant={assistant} applied={applied} preview={client.preview}
            onApply={(plan, region) => {
              editor.apply(plan)
              setApplied(plan)
              assistant.selectPlan(plan, region)
            }}
            onTools={() => onPanel('tools')} />
        )}
        {panel === 'tools' && (
          <>
            <RetouchStudioTools editor={editor} image={source} />
            <RetouchSubmit editor={editor} submission={submission} guardrail={guardrail} preview={client.preview}
              account={account} />
          </>
        )}
      </aside>
      {submission.confirm && (
        <GuardrailModal account={account} estimate={submission.confirm} busy={submission.busy}
          actionTitle={toolName + (local ? draft.blend ? ' · 允许向外融合' : ' · 严格保护' : ' · 整图处理')}
          onCancel={submission.cancel} onConfirm={(token) => void submission.submit(token)} />
      )}
    </div>
  )
}

export function RetouchStudio({ initial, client, queue, account, guardrail, onClose, onGalleryChange, onQueueChange }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [source, setSource] = useState(initial)
  const [panel, setPanel] = useState<Panel>(initial ? 'assistant' : 'history')
  const [busy, setBusy] = useState(false)
  const [job, setJob] = useState<QueueRow | null>(null)
  const history = panel === 'history'
  const revision = queue.filter((row) => row.id.startsWith('rt-') && row.archivedImageIds.length)
    .map((row) => row.id + '/' + row.archivedImageIds.length).join(',')

  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  useEffect(() => {
    setJob((current) => current && (queue.find((row) => row.id === current.id) ?? current))
  }, [queue, job?.id])

  return (
    <dialog ref={dialog} className="rt-studio" aria-labelledby="rt-title"
      onCancel={(e) => {
        if (e.target !== dialog.current) return
        e.preventDefault()
        if (!busy) onClose()
      }}>
      <header className="rt-top">
        <h2 id="rt-title"><WandSparkles />微调工作台</h2>
        {source && (
          <p className="rt-source">
            修改起点 · {source.isRetouch ? '版本 ' + source.id.slice(-6) : '原图'}
            <span> · {modelDisplayName(source.model)} · Seed {source.seed ?? '未知'}</span>
          </p>
        )}
        {client.preview && <span className="status-tag gold">离线预览</span>}
        <nav aria-label="微调工作台分区">
          {panels.map(([key, label, Icon, help]) => (
            <button key={key} type="button" aria-pressed={panel === key} data-help={help}
              disabled={busy || (!source && key !== 'history')} onClick={() => setPanel(key)}>
              <Icon />{label}
            </button>
          ))}
        </nav>
        <button type="button" className="icon-button" aria-label="关闭微调工作台" disabled={busy}
          data-help="结束助手会话并离开微调，保留历史和已提交的任务。" onClick={onClose}><X /></button>
      </header>
      {job && !history && <JobNotice row={job} busy={busy} onHistory={() => setPanel('history')} onDismiss={() => setJob(null)} />}
      {source && (
        <Editor key={source.id} source={source} client={client} account={account} guardrail={guardrail}
          panel={panel} onPanel={setPanel} onBusy={setBusy}
          onAccepted={(row) => { setJob(row); onQueueChange() }} />
      )}
      {history && (
        <RetouchStudioHistory client={client} source={source} revision={revision}
          onGalleryChange={onGalleryChange}
          onEdit={(image) => {
            if (image.id !== source?.id) {
              setSource(image)
              setJob(null)
            }
            setPanel('assistant')
          }} />
      )}
    </dialog>
  )
}
