import { useState } from 'react'
import {
  AlertCircle, BatteryCharging, Check, ChevronRight, CircleDashed, Coins, Grid2X2,
  Minus, RefreshCw, ShieldOff, Sparkles,
} from 'lucide-react'
import {
  baseAdjustment, batteryValue, billedDimensions, chargeReasons, formatCount, opusStatus, priceLabel,
} from '../lib/billing'
import { computeEffectiveState, modelDisplayName, OPUS_FREE_MAX_PIXELS, OPUS_FREE_MAX_STEPS } from '../lib/recipe'
import type { AccountState, CostEstimate, GenerationRecipe } from '../types/domain'
import { CostBreakdown } from './CostBreakdown'
import { StudioDialog } from './StudioDialog'

export interface GenerationBarProps {
  recipe: GenerationRecipe
  account: AccountState | null
  costEstimate: CostEstimate | null
  estimateError: string
  pendingInput: string
  batchCount: number
  busy: boolean
  guarded: boolean
  onChangeBatchCount: (count: number) => void
  onEnqueueGeneration: () => void
  onOpenXyModal: () => void
  onRetryEstimate: () => void
  onAdjustBase: (changes: NonNullable<ReturnType<typeof baseAdjustment>>) => void
}

function Rule({ label, detail, ok }: { label: string; detail: string; ok: boolean | null }) {
  const Icon = ok === null ? Minus : ok ? Check : AlertCircle
  return (
    <li className={ok === null ? 'skipped' : ok ? 'met' : 'unmet'}>
      <span><Icon /> {label}</span>
      <b>{detail}</b>
    </li>
  )
}

function CostDetails({
  account, recipe, batchCount, guarded, costEstimate, estimateError, onAdjustBase, onRetryEstimate, onClose,
}: GenerationBarProps & { onClose: () => void }) {
  const eff = computeEffectiveState(recipe)
  const { width, height, pixels } = billedDimensions(recipe)
  const membership = opusStatus(account)
  const battery = account?.usageBattery
  const changes = baseAdjustment(recipe)
  const billable = computeEffectiveState({ ...recipe, ...changes })
  const extra = eff.activeReferenceCount > 0 || (!eff.vibesSuspended && eff.activeVibeCount > 0)
  const insufficient = account && !account.stale && costEstimate && account.anlasBalance < costEstimate.totalAnlas
  return (
    <StudioDialog className="pricing-dialog" id="price-title" title="费用明细" onClose={onClose}>
      <div className="dialog-scroll" role="region" aria-label="费用明细正文" tabIndex={0}>
        <div className="price-spec">
          <strong>{modelDisplayName(eff.effectiveModel)}</strong>
          <span>{batchCount} 次 × 每次 {recipe.nSamples} 张，共 {batchCount * recipe.nSamples} 张</span>
        </div>
        {costEstimate ? <CostBreakdown estimate={costEstimate} /> : estimateError ? (
          <div className="inline-banner danger">
            <span>{estimateError}</span>
            <button type="button" className="chip-btn" onClick={onRetryEstimate}><RefreshCw />重新预估</button>
          </div>
        ) : <p role="status">正在预估…</p>}
        {insufficient && <p className="danger-text">余额低于本次预估，提交后可能被服务端拒绝。</p>}

        <section>
          <h3>Opus 基础费减免条件</h3>
          <ul className="price-rules">
            <Rule label="有效 Opus" ok={!membership} detail={membership ?? '已核实'} />
            <Rule label={`面积 ≤ ${formatCount(OPUS_FREE_MAX_PIXELS)} 像素`} ok={eff.withinOpusPixelLimit}
              detail={`${width} × ${height} · ${formatCount(pixels)} 像素`} />
            <Rule label={`有效步数 ≤ ${OPUS_FREE_MAX_STEPS}`} ok={eff.withinOpusStepLimit}
              detail={`${eff.effectiveSteps} 步${eff.effectiveMedium ? ' · Medium 固定' : eff.promotedToHigh ? ' · 已升至 High' : ''}`} />
            <Rule label="每次只生成 1 张" ok={recipe.nSamples === 1} detail={`每次 ${recipe.nSamples} 张`} />
            {recipe.img2img && <Rule label="不使用重绘底图" ok={false} detail="已启用 Img2Img，按付费预估" />}
            <Rule label="V5 免费电量" ok={!eff.effectiveV5 ? null : !membership && battery?.available === true}
              detail={!eff.effectiveV5 ? 'V4.5 无需电量' : membership ? '暂不计入减免'
                : battery?.available === false ? '不可用' : battery?.available == null ? '未知' : batteryValue(battery)} />
          </ul>
          <p>使用底图重绘时按付费预估。宽高分别按 64 像素对齐。832×1216 和 1024×1024 在面积范围内，1024×1536 超限。</p>
          {batchCount > 1 && <p>每批按多次请求执行，逐次检查权益。V5 电量可能在执行中耗尽。</p>}
        </section>

        <section>
          <h3>附加费用</h3>
          <p>精准参考每个每张 +5 Anlas。V4.5 的 Vibe 从第 5 个起，每个每张 +2 Anlas。同批需新编码的 Vibe 去重后每个 +2 Anlas。</p>
          {eff.activeVibeCount > 0 && eff.vibesSuspended && <p>本次 Vibe 已挂起，不计算 Vibe 费用。</p>}
          {extra && <p>即使基础费减免，生效的附加费用仍会收取。</p>}
        </section>
        <p className="price-disclaimer">
          {guarded ? '已开启扣费保护，付费前需确认。' : '扣费保护已关，提交时不会再次询问。'}
          预估仅供参考，最终扣费以服务端为准。
        </p>
      </div>
      {changes && (
        <footer className="price-adjust">
          <div>
            <strong>{changes.width ?? width} × {changes.height ?? height} · {billable.effectiveSteps} 步 · 每次 1 张</strong>
            <p>保留参考及重复次数，调整后重新估价。</p>
          </div>
          <button type="button" className="outline" onClick={() => { onAdjustBase(changes); onClose() }}>
            调回基础范围
          </button>
        </footer>
      )}
    </StudioDialog>
  )
}

export function GenerationBar(props: GenerationBarProps) {
  const {
    recipe, account, costEstimate, estimateError, batchCount, busy, guarded, pendingInput,
    onChangeBatchCount, onEnqueueGeneration, onOpenXyModal,
  } = props
  const [details, setDetails] = useState(false)
  const total = costEstimate?.totalAnlas
  const type = total === undefined ? 'pending' : total === 0 ? 'free' : 'paid'
  const priceHint = costEstimate?.lineItems.map((item) =>
    `${priceLabel(item.label)}: ${item.quantity} × ${item.unitAnlas} = ${item.totalAnlas} Anlas`).join(' | ')
  const reasons = chargeReasons(recipe, account, costEstimate)
  const usage = computeEffectiveState(recipe).effectiveV5
  const insufficient = account && !account.stale && total !== undefined && account.anlasBalance < total
  const reason = total === undefined
    ? pendingInput ? '读取完成后，将重新预估费用' : estimateError || '正在核对尺寸、步数和参考费用'
    : total === 0
      ? usage ? 'Opus 基础费减免，使用 V5 电量' : 'Opus 基础费减免，无需 V5 电量'
      : reasons.join(' · ') || '本次按付费预估'
  return (
    <div className="generation-action-bar" role="region" aria-label="生成触发栏">
      <div className="quote-line">
        <div className={`quote-amount ${type}`} aria-live="polite" aria-atomic="true" title={estimateError || priceHint}>
          {total === undefined ? (
            <>{estimateError ? <AlertCircle /> : <CircleDashed className="spin" />}
              <span>{pendingInput ? `正在读取${pendingInput}…` : estimateError ? '预估失败' : '正在预估…'}</span></>
          ) : total === 0 ? (
            <>{usage ? <BatteryCharging /> : <Check />}<span>预计免费 <b>0</b> Anlas</span></>
          ) : <><Coins /><span>预计消耗 <b>{formatCount(total)}</b> Anlas</span></>}
        </div>
        <button type="button" className="price-info" disabled={!!pendingInput} aria-haspopup="dialog" onClick={() => setDetails(true)}>
          费用明细 <ChevronRight />
        </button>
      </div>
      <p className="quote-reason" id="quote-reason">
        {!guarded && <strong><ShieldOff />保护已关 · </strong>}
        {insufficient && <strong>余额不足 · </strong>}
        {reason}
      </p>
      <div className="action-bar-controls">
        <label className="batch-selector">
          <span>重复</span>
          <select aria-label="批量生成次数" value={batchCount}
            onChange={(event) => onChangeBatchCount(Number(event.target.value))}>
            {[1, 2, 3, 4, 5, 8, 10, 15, 20].map((n) => <option key={n} value={n}>{n} 次</option>)}
          </select>
        </label>
        <span className="total-images">共 {batchCount * recipe.nSamples} 张</span>
        <button type="button" className="outline xy-trigger" aria-label="XY 矩阵" disabled={!!pendingInput} onClick={onOpenXyModal}>
          <Grid2X2 /> XY <span>矩阵</span>
        </button>
        <button type="button" className="primary generate-trigger" aria-describedby="quote-reason"
          disabled={busy || !costEstimate} onClick={(event) => { if (event.detail <= 1) onEnqueueGeneration() }}>
          <Sparkles /> 生成 / 加入队列
        </button>
      </div>
      {details && <CostDetails {...props} onClose={() => setDetails(false)} />}
    </div>
  )
}
