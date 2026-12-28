import { Coins } from 'lucide-react'
import type { CostEstimate } from '../types/domain'
import { formatCount, priceLabel } from '../lib/billing'

export function CostBreakdown({ estimate }: { estimate: CostEstimate }) {
  return (
    <div className="cost-breakdown-table" role="region" aria-label="Anlas 消费明细">
      {estimate.lineItems.map((item, index) => (
        <div key={index} className="cost-line-row">
          <span>{priceLabel(item.label)}</span>
          <span className="cost-line-math">
            {item.quantity} × {item.unitAnlas} = <b>{formatCount(item.totalAnlas)}</b> Anlas
          </span>
        </div>
      ))}
      <div className="cost-total-row">
        <span>本次预计总消耗</span>
        <strong className={estimate.totalAnlas > 0 ? 'paid' : 'free'}>
          <Coins /> {formatCount(estimate.totalAnlas)} Anlas
        </strong>
      </div>
    </div>
  )
}
