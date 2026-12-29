import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, BatteryCharging, ShieldAlert, X } from 'lucide-react'
import { formatCount, freeGenerationCount } from '../lib/billing'
import type { AccountState, CostEstimate } from '../types/domain'
import { CostBreakdown } from './CostBreakdown'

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
  const dialog = useRef<HTMLDialogElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const token = estimate.allowPaidSpendToken
  const [firstQuote] = useState(token)

  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])

  // A second guardrail response can replace the first quote in this dialog.
  // Move keyboard focus away from the paid action until it has been reviewed.
  useEffect(() => {
    cancel.current?.focus({ preventScroll: true })
    if (body.current) body.current.scrollTop = 0
  }, [token])

  const balance = account && !account.stale ? account.anlasBalance : null
  const remaining = balance === null ? null : balance - estimate.totalAnlas
  const freeCount = freeGenerationCount(estimate)
  const canConfirm = !busy && Boolean(token?.trim())

  return (
    <dialog
      ref={dialog}
      className="spend-dialog guardrail-dialog"
      aria-labelledby="guardrail-modal-title"
      aria-describedby="guardrail-purpose"
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) onCancel()
      }}
      onClick={(e) => {
        if (!busy && e.target === dialog.current) onCancel()
      }}
    >
      <header className="spend-header">
        <h2 id="guardrail-modal-title"><ShieldAlert /> Anlas 支出保护确认</h2>
        <button type="button" className="icon-button" onClick={onCancel} disabled={busy} aria-label="关闭支出确认">
          <X />
        </button>
      </header>

      <div ref={body} className="spend-scroll" tabIndex={0} role="region" aria-label="核对账户与报价">
        <p id="guardrail-purpose">
          <strong>{actionTitle}</strong> 预计使用付费点数。实际扣费以服务端为准。
        </p>
        {!token?.trim() ? (
          <p className="inline-banner danger" role="alert">
            <AlertTriangle /> 未收到有效的费用确认信息，请取消后重新提交。
          </p>
        ) : firstQuote !== token && (
          <p className="inline-banner amber" role="alert">
            <AlertTriangle /> 费用预估已更新，请重新核对明细。
          </p>
        )}
        <div className="guardrail-balance">
          {freeCount > 0 && (
            <span>
              <BatteryCharging /> 免费电量减免
              <b>{freeCount} 次基础生成</b>
            </span>
          )}
          <span>
            {account?.stale ? '上次查询余额（已失效）' : '当前账户余额'}
            <b>{account ? formatCount(account.anlasBalance) + ' Anlas' : '未验证在线余额'}</b>
          </span>
          {remaining !== null && (
            <span className={remaining < 0 ? 'danger-text' : ''}>
              {remaining < 0 ? '预计还差' : '执行后预计剩余'}
              <b>{formatCount(Math.abs(remaining))} Anlas</b>
            </span>
          )}
        </div>
        {remaining !== null && remaining < 0 && (
          <p className="inline-banner danger" role="alert">
            <AlertTriangle /> 当前 Anlas 余额低于本次预计总消耗，提交后可能被服务端拒绝。
          </p>
        )}
        <CostBreakdown estimate={estimate} />
      </div>

      <footer className="spend-footer">
        <button ref={cancel} type="button" className="outline" disabled={busy} onClick={onCancel}>取消</button>
        <button
          type="button"
          className="primary confirm-spend"
          disabled={!canConfirm}
          onClick={(event) => {
            // The first click can return a new quote before the second lands.
            if (event.detail > 1 || !canConfirm) return
            onConfirm(token)
          }}
        >
          {freeCount > 0 ? `确认使用免费电量${estimate.totalAnlas > 0 ? `并消耗 ${formatCount(estimate.totalAnlas)} Anlas` : ''} 执行`
            : `确认消耗 ${formatCount(estimate.totalAnlas)} Anlas 并执行`}
        </button>
      </footer>
    </dialog>
  )
}
