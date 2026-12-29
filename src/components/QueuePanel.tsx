import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import {
  AlertTriangle, CheckCircle2, Clock, Coins, ListFilter, ListOrdered, Loader2,
  Pause, Play, RefreshCw, RotateCcw, Trash2, XCircle,
} from 'lucide-react'
import type { QueueRow, QueueStatus } from '../types/domain'
import { formatCount } from '../lib/billing'
import { computeEffectiveState, modelDisplayName } from '../lib/recipe'
import { StudioDialog } from './StudioDialog'

export interface QueueView {
  rows: QueueRow[]
  status: 'loading' | 'failed' | 'ready'
  activeCount: number | null
  read: () => void
}

export function QueueReadNotice({ queue, forUpdate = false }: { queue: QueueView; forUpdate?: boolean }) {
  if (queue.status === 'ready') return null
  if (queue.status === 'loading') return <p role="status">正在读取生成队列，请稍候。</p>
  return (
    <>
      <p role="alert">生成队列读取失败，{forUpdate ? '暂不能安装更新。' : '无法确认全部任务的状态。'}</p>
      <button type="button" className="outline sm" onClick={queue.read}>
        <RefreshCw /> 重试读取队列
      </button>
    </>
  )
}

type Command = () => void | Promise<void>

interface QueuePanelProps {
  queue: QueueView
  onPauseQueue: Command
  onResumeQueue: Command
  onCancelItem: (id: string) => void | Promise<void>
  onRetryItem: (id: string) => void | Promise<void>
  onRemoveItem: (id: string) => void | Promise<void>
  onClearFinished: Command
  onRefreshAccount: Command
}

const STATUS = {
  Running: { label: '生成中', icon: Loader2, tone: 'running', group: 'active' },
  Pending: { label: '排队中', icon: Clock, tone: 'neutral', group: 'active' },
  Paused: { label: '已暂停', icon: Pause, tone: 'muted', group: 'active' },
  Completed: { label: '已完成', icon: CheckCircle2, tone: 'mint', group: 'history' },
  Failed: { label: '失败', icon: XCircle, tone: 'danger', group: 'attention' },
  Cancelled: { label: '已取消', icon: XCircle, tone: 'muted', group: 'history' },
  MaybeProcessed: { label: '疑似已扣费', icon: AlertTriangle, tone: 'amber', group: 'attention' },
} as const satisfies Record<QueueStatus, { label: string; icon: typeof Clock; tone: string; group: string }>

type Filter = 'all' | (typeof STATUS)[QueueStatus]['group']

function localOnly(item: QueueRow) {
  return 'localRetryOnly' in item && item.localRetryOnly === true
}

// The worker can complete archiving while reporting a truncated response or
// fewer images than requested. These records need review, never resubmission.
function partialResult(item: QueueRow) {
  return item.status === 'Completed' && Boolean(item.error)
}

function costTone(anlas: number, current: boolean) {
  return anlas > 0 ? 'queue-paid' : current ? 'queue-free' : 'queue-previous'
}

function summarize(rows: QueueRow[]) {
  // Keep original queue positions visible even for repeated prompts and XY
  // cells. Commands always use the stable item ID, never the display number.
  const active: number[] = []
  const attention: number[] = []
  const history: number[] = []
  const groups = { active, attention, history }
  const finished: QueueRow[] = []
  let pending = 0
  let paused = 0
  let uncertain = 0
  let partial = 0
  let estimate = 0

  for (const [index, item] of rows.entries()) {
    const group = STATUS[item.status].group
    if (partialResult(item)) {
      attention.push(index)
      partial++
    } else {
      groups[group].push(index)
    }
    if (group === 'active') estimate += item.estimatedAnlas
    if (item.status === 'Pending') pending++
    if (item.status === 'Paused') paused++
    if (item.status === 'MaybeProcessed' && !localOnly(item)) uncertain++
    // clear_finished_queue also removes failed jobs, including XY finalizers.
    // Staged images awaiting local recovery stay in MaybeProcessed.
    if (item.status === 'Failed' || group === 'history') finished.push(item)
  }
  return {
    ...groups, all: [...active, ...attention, ...history], finished,
    running: active.length - pending - paused, pending, paused, uncertain, partial, estimate,
  }
}

type Removal = { position: number; rows: [QueueRow] } | { position?: never; rows: QueueRow[] }

function RemovalDialog({
  removal, current, ready, onCancel, onConfirm,
}: {
  removal: Removal
  current: QueueRow[]
  ready: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const { rows, position } = removal
  // A worker can finish or claim a task while the user reads the warning.
  const changed = !ready || current.length !== rows.length || rows.some((item, index) =>
    item.id !== current[index].id || item.status !== current[index].status
    || localOnly(item) !== localOnly(current[index]) || partialResult(item) !== partialResult(current[index]))
  const count = (status: QueueStatus) => rows.filter((item) => item.status === status).length
  const abandonsGrid = rows.some((item) => item.sweepId && item.status !== 'Completed')

  return (
    <StudioDialog className="queue-confirm" id="queue-removal-title"
      title={position ? `移除任务 #${position}` : '清理全部已结束的任务'} onClose={onCancel}>
      <div className="dialog-scroll" role="region" aria-label="任务移除详情" tabIndex={0}>
        {position ? (
          <p className="queue-confirm-prompt">{STATUS[rows[0].status].label} · {promptExcerpt(rows[0])}</p>
        ) : (
          <p>已完成 {count('Completed')} · 失败 {count('Failed')} · 已取消 {count('Cancelled')}</p>
        )}
        <p>{!position && '清理范围包含筛选外的记录。'}移除后无法从队列重试，不删除已归档的图片。</p>
        {abandonsGrid && <p className="queue-caution">移除未完成的 XY 任务会放弃对应矩阵的本地拼图。</p>}
        {rows.some(partialResult) && <p className="queue-caution">包含收图异常的记录，请先核对图片和余额。</p>}
        {position && rows[0].status === 'MaybeProcessed' && (
          <p className="queue-caution">请先核对余额和收图情况。移除记录不会退款。</p>
        )}
        {changed && <p role="alert">任务状态已变化，请返回队列重新核对。</p>}
      </div>
      <footer>
        <button type="button" className="outline" onClick={onCancel}>取消</button>
        <button type="button" className="outline queue-destructive" disabled={changed} onClick={onConfirm}>
          {position ? '确认移除' : '确认清理'}
        </button>
      </footer>
    </StudioDialog>
  )
}

function promptExcerpt(item: QueueRow) {
  return ('prompt' in item ? item.prompt : item.resolved?.prompt || item.recipe.prompt) || '仅质量词 / 空白提示词'
}

function useQueueCommand() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)

  // The parent resolves after IPC, including any guardrail prompt it opens.
  async function run(command: Command) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      await command()
    } catch {
      setError('队列操作未完成，请刷新队列核对状态。')
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  function click(command: Command) {
    return (event: MouseEvent<HTMLButtonElement>) => {
      // A rapid second click can arrive after a fast local command has settled.
      if (event.detail < 2) void run(command)
    }
  }
  return { busy, error, run, click }
}

export function QueuePanel({
  queue: view, onPauseQueue, onResumeQueue, onCancelItem, onRetryItem,
  onRemoveItem, onClearFinished, onRefreshAccount,
}: QueuePanelProps) {
  const [filter, setFilter] = useState<Filter>('all')
  const [removal, setRemoval] = useState<Removal | null>(null)
  const command = useQueueCommand()
  // A slow subscription read must not prevent pausing or cancelling a job.
  const balance = useQueueCommand()
  const summary = useMemo(() => summarize(view.rows), [view.rows])
  const { active, pending, paused, running, uncertain, partial, estimate, finished } = summary
  const ready = view.status === 'ready'
  const blocked = command.busy || !ready
  const visible = summary[filter]

  useEffect(() => {
    // A history filter must not hide the next batch after a full clear.
    if (ready && !view.rows.length) setFilter('all')
  }, [ready, view.rows.length])

  function renderTask(index: number) {
    const item = view.rows[index]
    const { icon: Icon, label, tone, group } = STATUS[item.status]
    const local = localOnly(item)
    const incomplete = partialResult(item)
    const retouch = item.id.startsWith('rt-')
    const maybe = item.status === 'MaybeProcessed'
    const isRunning = item.status === 'Running'
    const cancelling = isRunning && item.error?.startsWith('已请求取消')
    const currentPrice = ready && (isRunning || item.status === 'Pending')
    const prompt = promptExcerpt(item)
    return (
      <li key={item.id} className={`queue-item-card status-${item.status.toLowerCase()}`}>
        <div className="queue-item-top">
          <span className="queue-position">#{index + 1}</span>
          <span className={`status-tag ${local || incomplete ? 'amber' : tone}`}>
            <Icon className={isRunning ? 'spin' : undefined} />
            {local ? '待本地恢复' : incomplete ? '收图异常' : label}
          </span>
          <span className={`queue-cost ${local ? 'queue-free' : costTone(item.estimatedAnlas, currentPrice)}`}>
            {local ? '重试不扣费' : `${currentPrice ? '预估' : '原预估'} ${formatCount(item.estimatedAnlas)} Anlas`}
          </span>
        </div>
        <p className="queue-prompt-excerpt" title={prompt}>{prompt}</p>
        {local && <strong className="queue-local">{maybe ? '已收到图片，不会重新生成' : '单图已归档，仅在本地拼图'}</strong>}
        {item.error && <p className={local || cancelling ? 'queue-note' : 'queue-error-text'}>{item.error}</p>}
        {isRunning && <p className="queue-note">取消后，已发出的请求仍可能扣费。</p>}
        <div className="queue-item-actions">
          <span className="queue-model">
            {modelDisplayName('model' in item ? item.model : computeEffectiveState(item.recipe).effectiveModel)}
            {retouch && <span>微调</span>}
            {item.sweepId && <span>XY 矩阵</span>}
          </span>
          {group === 'active' && (
            <button type="button" className="chip-btn" aria-description={`任务 #${index + 1}`} disabled={command.busy || cancelling}
              onClick={command.click(() => onCancelItem(item.id))}>
              {cancelling ? '已请求取消' : '取消'}
            </button>
          )}
          {((maybe && (!retouch || local)) || item.status === 'Failed' || item.status === 'Cancelled') && (
            <button type="button" className="chip-btn" aria-description={`任务 #${index + 1}`} disabled={blocked || (!local && balance.busy)}
              onClick={command.click(() => onRetryItem(item.id))}>
              <RotateCcw /> {local
                ? maybe ? '仅重试本地归档' : '仅重试本地拼图'
                : maybe ? '确认手动重试' : '重试'}
            </button>
          )}
          {!isRunning && !local && (
            <button type="button" className="icon-btn-sm danger-icon" title="移除队列项"
              aria-label={`移除队列项 ${item.id}`} disabled={blocked}
              onClick={() => setRemoval({ position: index + 1, rows: [item] })}>
              <Trash2 />
            </button>
          )}
        </div>
      </li>
    )
  }

  return (
    <section className="panel-section queue-panel" aria-label="生成队列管理">
      <QueueReadNotice queue={view} />
      {(command.error || balance.error) && <p role="alert">{command.error || balance.error}</p>}
      {view.rows.length > 0 ? (
        <>
          <div className="queue-toolbar">
            <label className="queue-filter">
              <ListFilter aria-hidden="true" />
              <select aria-label="筛选队列任务" value={filter} onChange={(e) => {
                setFilter(e.currentTarget.value as Filter)
                const panel = e.currentTarget.closest('[role="tabpanel"]')
                if (panel) panel.scrollTop = 0
              }}>
                <option value="all">全部任务 ({summary.all.length})</option>
                <option value="active">运行与待执行 ({active.length})</option>
                <option value="attention">需处理 ({summary.attention.length})</option>
                <option value="history">完成与取消 ({summary.history.length})</option>
              </select>
            </label>
            {ready && (
              <button type="button" className="icon-btn-sm" aria-label="刷新队列" title="刷新队列"
                disabled={command.busy} onClick={view.read}>
                <RefreshCw />
              </button>
            )}
            <button type="button" className="ghost-btn" aria-label="清理已完成"
              aria-description="清理所有已完成、失败和已取消的任务，不受筛选限制"
              title="清理已完成、失败和已取消的任务"
              disabled={blocked || !finished.length} onClick={() => setRemoval({ rows: finished })}>
              <Trash2 /> 清理
            </button>
          </div>

          {!ready && <p className="queue-note">以下仅为已知记录，暂不汇总费用。</p>}
          {ready && active.length > 0 && (
            <section className="queue-summary" aria-label="运行与待执行预估" aria-live="polite">
              <div>
                <h3>{paused ? '原预估' : '预估合计'} · {active.length} 项</h3>
                <strong className={costTone(estimate, !paused)}>
                  <Coins /> {formatCount(estimate)} Anlas
                </strong>
              </div>
              <p>运行 {running} · 排队 {pending} · 暂停 {paused}</p>
              <p className="queue-note">{paused ? '继续前重新核价' : '仅统计以上任务'}，扣费以服务端为准。</p>
            </section>
          )}
          {(pending > 0 || paused > 0) && (
            <div className="queue-controls-bar">
              <button type="button" className="outline sm" disabled={command.busy || !pending}
                title="暂停尚未发送的任务" onClick={command.click(onPauseQueue)}>
                <Pause /> 暂停队列
              </button>
              <button type="button" className="outline sm" disabled={blocked || balance.busy || !paused}
                title="重新核价并恢复暂停任务" onClick={command.click(onResumeQueue)}>
                <Play /> 继续队列
              </button>
            </div>
          )}

          {uncertain + partial > 0 && (
            <div role="alert" className="queue-warning">
              <strong><AlertTriangle /> {uncertain ? '请求可能已扣费，已禁止自动重试' : '收图异常，已保存收到的图片'}</strong>
              <p>请核对 {uncertain + partial} 项收图记录{uncertain ? '，避免重复扣费。' : '与账户余额。'}</p>
              <button type="button" className="outline sm" disabled={command.busy || balance.busy} onClick={balance.click(onRefreshAccount)}>
                <RefreshCw className={balance.busy ? 'spin' : undefined} /> 核对账户余额
              </button>
            </div>
          )}
          {!visible.length && <p className="queue-note">此分类暂无任务，可切换到「全部任务」。</p>}
          <ul className="queue-list" aria-label="队列任务">
            {visible.map(renderTask)}
          </ul>
        </>
      ) : ready && (
        <div className="queue-empty">
          <ListOrdered />
          <h3>队列空闲</h3>
          <p>在画布下方提交生成或 XY 矩阵任务，这里会按顺序显示进度与费用预估。</p>
          <button type="button" className="outline sm" disabled={command.busy} onClick={view.read}>
            <RefreshCw /> 刷新队列
          </button>
        </div>
      )}

      {removal && (
        <RemovalDialog removal={removal} ready={!blocked}
          current={removal.position ? view.rows.filter((row) => row.id === removal.rows[0].id) : finished}
          onCancel={() => setRemoval(null)}
          onConfirm={() => {
            setRemoval(null)
            void command.run(removal.position ? () => onRemoveItem(removal.rows[0].id) : onClearFinished)
          }}
        />
      )}
    </section>
  )
}
