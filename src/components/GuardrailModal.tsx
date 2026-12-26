import { useEffect, useRef } from 'react'
import { AlertTriangle, Coins, ShieldAlert, X } from 'lucide-react'
import type { AccountState, CostEstimate } from '../types/domain'

interface GuardrailModalProps {
  estimate: CostEstimate
  actionTitle: string
  account: AccountState | null
  busy: boolean
  onConfirm: (allowPaidSpendToken: string | null) => void
  onCancel: () => void
}

export function GuardrailModal({
  estimate,
  actionTitle,
  account,
  busy,
  onConfirm,
  onCancel,
}: GuardrailModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const el = dialogRef.current
    if (!el) return
    if (!el.open) el.showModal()
    return () => {
      if (el.open) el.close()
    }
  }, [])

  const insufficient = account !== null && !account.stale && account.anlasBalance < estimate.totalAnlas

  return (
    <dialog
      ref={dialogRef}
      className="guardrail-dialog"
      aria-labelledby="guardrail-modal-title"
      onCancel={(e) => {
        if (busy) e.preventDefault()
        else onCancel()
      }}
      onClick={(e) => {
        if (!busy && e.target === dialogRef.current) onCancel()
      }}
    >
      <div className="modal-body">
        <header>
          <h2 id="guardrail-modal-title" className="guardrail-heading">
            <ShieldAlert /> Anlas 支出保护确认
          </h2>
          <button
            type="button"
            className="icon-button"
            onClick={onCancel}
            disabled={busy}
            aria-label="关闭支出确认"
          >
            <X />
          </button>
        </header>

        <p className="guardrail-lead">
          操作 <b>{actionTitle}</b> 预计消耗付费 Anlas。单次多图按全价预估，实际扣费以服务端为准。
        </p>

        <div className="cost-breakdown-table" role="region" aria-label="Anlas 消费明细">
          {estimate.lineItems.map((item, idx) => (
            <div key={`${item.label}-${idx}`} className="cost-line-row">
              <span className="cost-line-label">{item.label}</span>
              <span className="cost-line-math mono-readout">
                {item.quantity} × {item.unitAnlas} = <b>{item.totalAnlas}</b> Anlas
              </span>
            </div>
          ))}
          <div className="cost-total-row">
            <span>本次预计总消耗</span>
            <strong className="total-anlas-value">
              <Coins /> {estimate.totalAnlas.toLocaleString('en-US')} Anlas
            </strong>
          </div>
        </div>

        <div className="balance-check-bar">
          <span>
            {account?.stale ? '上次查询余额（已失效）：' : '当前账户余额：'}{' '}
            <b>{account ? `${account.anlasBalance.toLocaleString('en-US')} Anlas` : '未验证在线余额'}</b>
          </span>
          {account && !account.stale && !insufficient && (
            <span className="after-balance mono-readout">
              执行后预计剩余 {(account.anlasBalance - estimate.totalAnlas).toLocaleString('en-US')} Anlas
            </span>
          )}
        </div>

        {insufficient && (
          <div className="inline-banner danger" role="alert">
            <AlertTriangle />
            <span>当前 Anlas 余额低于本次预计总消耗，提交后可能被服务端拒绝。</span>
          </div>
        )}

        <footer className="guardrail-footer">
          <button type="button" className="outline" disabled={busy} onClick={onCancel}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => onConfirm(estimate.allowPaidSpendToken)}
          >
            确认消耗 {estimate.totalAnlas} Anlas 并执行
          </button>
        </footer>
      </div>
    </dialog>
  )
}
