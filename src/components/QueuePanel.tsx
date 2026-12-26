import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Grid,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Trash2,
  XCircle,
} from 'lucide-react'
import type { QueueRow, QueueStatus } from '../types/domain'
import { computeEffectiveState, modelDisplayName } from '../lib/recipe'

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

interface QueuePanelProps {
  queue: QueueView
  onPauseQueue: () => void
  onResumeQueue: () => void
  onCancelItem: (id: string) => void
  onRetryItem: (id: string) => void
  onRemoveItem: (id: string) => void
  onClearFinished: () => void
  onRefreshAccount: () => void
  onOpenXyModal: () => void
}

function statusMeta(status: QueueStatus): { label: string; tone: string } {
  switch (status) {
    case 'Running':
      return { label: '生成中', tone: 'gold' }
    case 'Pending':
      return { label: '排队中', tone: 'neutral' }
    case 'Paused':
      return { label: '已暂停', tone: 'muted' }
    case 'Completed':
      return { label: '已完成', tone: 'mint' }
    case 'Failed':
      return { label: '失败', tone: 'danger' }
    case 'Cancelled':
      return { label: '已取消', tone: 'muted' }
    case 'MaybeProcessed':
      return { label: '疑似已扣费', tone: 'amber' }
  }
}

export function QueuePanel({
  queue: view,
  onPauseQueue,
  onResumeQueue,
  onCancelItem,
  onRetryItem,
  onRemoveItem,
  onClearFinished,
  onRefreshAccount,
  onOpenXyModal,
}: QueuePanelProps) {
  const queue = view.rows
  const hasPaused = queue.some((q) => q.status === 'Paused')
  const hasPending = queue.some((q) => q.status === 'Pending')
  const hasFinished = queue.some((q) =>
    ['Completed', 'Failed', 'Cancelled'].includes(q.status),
  )

  return (
    <section className="panel-section queue-panel" aria-label="生成队列管理">
      <div className="section-header">
        <h3>生成队列{view.status === 'ready' && ` (${queue.length})`}</h3>
        <button type="button" className="chip-btn" onClick={onOpenXyModal}>
          <Grid /> 新建 XY 矩阵
        </button>
      </div>

      <div className="queue-controls-bar">
        <button
          type="button"
          className="outline sm"
          disabled={!hasPending}
          onClick={onPauseQueue}
        >
          <Pause /> 暂停队列
        </button>
        <button
          type="button"
          className="outline sm"
          disabled={!hasPaused}
          onClick={onResumeQueue}
        >
          <Play /> 继续队列
        </button>
        <button
          type="button"
          className="ghost-btn"
          disabled={!hasFinished}
          onClick={onClearFinished}
        >
          <Trash2 /> 清理已完成
        </button>
      </div>

      <QueueReadNotice queue={view} />
      {view.status === 'ready' && queue.length === 0 && (
        <p className="empty-hint">
          队列空闲。点击下方「生成 / 加入队列」或启动「XY 变量矩阵」可顺序执行后台批量任务。
        </p>
      )}
      {queue.length > 0 && (
        <ul className="queue-list">
          {queue.map((item) => {
            const localRetry = 'localRetryOnly' in item && item.localRetryOnly
            const meta = localRetry ? { label: '待本地恢复', tone: 'amber' } : statusMeta(item.status)
            return (
              <li
                key={item.id}
                className={`queue-item-card status-${item.status.toLowerCase()}`}
              >
                <div className="queue-item-top">
                  <span className={`status-tag ${meta.tone}`}>
                    {item.status === 'Running' && <Loader2 className="spin" />}
                    {item.status === 'Completed' && <CheckCircle2 />}
                    {item.status === 'Pending' && <Clock />}
                    {item.status === 'Failed' && <XCircle />}
                    {item.status === 'MaybeProcessed' && <AlertTriangle />}
                    {meta.label}
                  </span>

                  <span className="meta-pill">
                    {modelDisplayName('model' in item ? item.model : computeEffectiveState(item.recipe).effectiveModel)}
                  </span>
                  {item.sweepId && <span className="meta-pill">XY 矩阵</span>}
                  <span className="mono-readout queue-cost">
                    {localRetry ? '重试不扣费' : `${item.estimatedAnlas} Anlas`}
                  </span>
                </div>

                <p className="queue-prompt-excerpt">
                  {('prompt' in item ? item.prompt : item.resolved?.prompt || item.recipe.prompt) || '(仅质量词 / 空白提示词)'}
                </p>

                {item.status === 'MaybeProcessed' && (
                  <div className="inline-banner amber" role="alert">
                    <AlertTriangle />
                    <div className="maybe-processed-body">
                      <strong>{localRetry ? '已收到图片，不会重新生成' : '请求可能已扣费，已禁止自动重试'}</strong>
                      {item.error && <p>{item.error}</p>}
                      <div className="maybe-actions">
                        {!localRetry && <button
                          type="button"
                          className="chip-btn"
                          onClick={onRefreshAccount}
                        >
                          <RefreshCw /> 核对账户余额
                        </button>}
                        <button
                          type="button"
                          className="chip-btn active"
                          onClick={() => onRetryItem(item.id)}
                        >
                          <RotateCcw /> {localRetry ? '仅重试本地归档' : '确认手动重试'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {item.status !== 'MaybeProcessed' && item.error && (
                  <p className="queue-error-text">{item.error}</p>
                )}

                <div className="queue-item-actions">
                  {(item.status === 'Pending' || item.status === 'Running' || item.status === 'Paused') && (
                    <button
                      type="button"
                      className="chip-btn"
                      onClick={() => onCancelItem(item.id)}
                    >
                      取消
                    </button>
                  )}
                  {(item.status === 'Failed' || item.status === 'Cancelled') && (
                    <button
                      type="button"
                      className="chip-btn"
                      onClick={() => onRetryItem(item.id)}
                    >
                      <RotateCcw /> {localRetry ? '仅重试本地拼图' : '重试'}
                    </button>
                  )}
                  {item.status !== 'Running' && !localRetry && (
                    <button
                      type="button"
                      className="icon-btn-sm danger-icon"
                      aria-label={`移除队列项 ${item.id}`}
                      onClick={() => onRemoveItem(item.id)}
                    >
                      <Trash2 />
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
