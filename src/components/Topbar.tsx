import { useState, type ChangeEvent } from 'react'
import {
  ChevronDown, Coins, FileUp, Images, ListOrdered, PanelsTopLeft, RefreshCw,
  Settings2, ShieldCheck, ShieldOff,
} from 'lucide-react'
import logo from '../studio.svg'
import { batteryValue, formatCount, opusStatus } from '../lib/billing'
import { VIBE_FILES } from '../lib/importRecipe'
import type { AccountState, BootstrapState, UsageBatteryState } from '../types/domain'
import { StudioDialog } from './StudioDialog'

export type View = 'workbench' | 'gallery'

interface Props {
  state: BootstrapState
  busy: boolean
  refreshing: boolean
  view: View
  activeQueueCount: number | null
  onView: (view: View) => void
  onSettings: () => void
  onToggleGuardrail: () => void
  onOpenQueue: () => void
  onReverseImportFile: (file: File) => void
  onRefreshAccount: () => void
}

function Battery({ usage }: { usage?: UsageBatteryState }) {
  const value = batteryValue(usage)
  const percent = usage?.available === false ? 0 : Math.min(100, Math.max(0, usage?.percent ?? 0))
  return (
    <span className="account-battery" id="usage-battery" data-available={usage?.available ?? 'unknown'}
      aria-label={`V5 免费电量 · ${value}`}>
      <svg viewBox="0 0 30 18" fill="none" aria-hidden="true">
        <rect x="1" y="2" width="25" height="14" rx="3.5" stroke="currentColor" strokeWidth="1.7" />
        <path stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" d="M29 7v4" />
        <rect x="3.5" y="4.5" width={20 * percent / 100} height="9" rx="1.4" fill="currentColor" />
      </svg>
      <span><span className="meter-label">V5 免费电量</span><b>{value}</b></span>
    </span>
  )
}

function AccountDetails({ account, onClose }: { account: AccountState | null; onClose: () => void }) {
  const usage = account?.usageBattery
  const delay = usage?.timeUntilNextPercent
  const status = opusStatus(account)
  return (
    <StudioDialog id="usage-heading" title="账户用量" className="usage-dialog" onClose={onClose}>
      <div className="dialog-scroll">
        <p className={status ? 'usage-warning' : 'usage-valid'}>
          {status ? `${status}，暂不计入 Opus 减免。` : 'Opus 权益有效。'}
          {account?.stale && '下方仅为上次查询结果。'}
        </p>
        <section aria-label="点数构成">
          <h3>付费点数 <strong>{account ? formatCount(account.anlasBalance) : '—'} Anlas</strong></h3>
          <dl>
            <div><dt>订阅点数</dt><dd>{account ? formatCount(account.fixedTrainingStepsLeft) : '—'}</dd></div>
            <div><dt>另购点数</dt><dd>{account ? formatCount(account.purchasedTrainingSteps) : '—'}</dd></div>
          </dl>
          <p>付费生成先用订阅点数，耗尽后使用另购点数。</p>
        </section>
        <section aria-label="电量构成">
          <h3>V5 免费电量 <strong>{batteryValue(usage)}</strong></h3>
          <dl>
            <div><dt>可用状态</dt><dd>{status ? '不计入减免' : usage?.available === true ? '可用'
              : usage?.available === false ? '不可用' : '未知'}</dd></div>
            {usage?.purchasedPercent != null && <div><dt>另购电量</dt><dd>{usage.purchasedPercent}%</dd></div>}
            {delay != null && delay > 0 && !account?.stale &&
              <div><dt>查询时距下次充电</dt><dd>约 {Math.ceil(delay / 60)} 分钟</dd></div>}
          </dl>
          <p>电量随时间恢复。仅 V5 基础减免需要电量，V4.5 不受影响。实际消耗由服务端确定。</p>
        </section>
      </div>
    </StudioDialog>
  )
}

export function Topbar({
  state, busy, refreshing, view, activeQueueCount, onView, onSettings, onToggleGuardrail,
  onOpenQueue, onReverseImportFile, onRefreshAccount,
}: Props) {
  const { account, settings, token } = state
  const [details, setDetails] = useState(false)
  const guarded = settings.anlasGuardrailEnabled
  const breakdown = account
    ? `订阅 ${account.fixedTrainingStepsLeft} + 购买 ${account.purchasedTrainingSteps}`
    : '连接后显示 Anlas 余额'
  const status = refreshing ? '连接中' : account?.stale ? '上次余额' : account ? '已连接' : '未连接'
  const subscription = account && (account.isOpus ? 'Opus' : account.tier >= 3 ? '待核实' : `Tier ${account.tier}`)

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file) onReverseImportFile(file)
  }

  return (
    <header className="topbar">
      <div className="brand">
        <img src={logo} width="34" height="34" alt="" />
        <span>NAI Studio</span>
      </div>
      <nav aria-label="视图">
        <button type="button" aria-pressed={view === 'workbench'} onClick={() => onView('workbench')}>
          <PanelsTopLeft /> 工作台
        </button>
        <button type="button" aria-pressed={view === 'gallery'} onClick={() => onView('gallery')}>
          <Images /> 图库
        </button>
        {view === 'gallery' && activeQueueCount !== 0 && (
          <button type="button" onClick={onOpenQueue} title="查看生成队列任务">
            <ListOrdered /> 队列 {activeQueueCount ?? '—'}
          </button>
        )}
      </nav>
      <label className="import-trigger-btn" title="从 PNG、WebP 或 Vibe 文件导入配方">
        <FileUp /> <span>导入配方</span>
        <input type="file" aria-label="导入图片 / Vibe 逆向解析"
          accept={`${VIBE_FILES},.webp,image/webp`} onChange={handleFileChange} />
      </label>
      <div className="account-cluster">
        <span id="usage-status" className={`connection ${account?.stale ? 'stale' : account ? 'online' : ''}`}>
          {subscription && <b>{subscription}</b>}
          <span><i />{status}</span>
        </span>
        <button type="button" className="account-usage" aria-haspopup="dialog" aria-label="查看账户用量"
          aria-describedby="usage-status usage-balance usage-battery"
          aria-expanded={details} data-stale={!!account?.stale} onClick={() => setDetails(true)}>
          <span className="account-balance" id="usage-balance" title={breakdown}>
            <Coins />
            <span>
              <span className="meter-label">付费点数</span>
              <span><b>{account ? formatCount(account.anlasBalance) : '—'}</b> Anlas</span>
            </span>
          </span>
          <Battery usage={account?.usageBattery} />
          <ChevronDown className="meter-more" />
        </button>
        {token.hasToken && (
          <button type="button" className="icon-button refresh-account" disabled={busy}
            aria-label="刷新账户" title="刷新账户余额与电量" onClick={onRefreshAccount}>
            <RefreshCw className={refreshing ? 'spin' : ''} />
          </button>
        )}
      </div>
      <div className="topbar-actions">
        <button type="button" className="guardrail" role="switch" aria-label="Anlas Guardrail"
          aria-checked={guarded} disabled={busy} onClick={onToggleGuardrail}
          title={guarded ? '付费前需要确认' : '支出保护已关闭，付费操作将直接提交'}>
          {guarded ? <ShieldCheck /> : <ShieldOff />}
          <span>{guarded ? '扣费保护' : '保护已关'}</span><span className="switch" />
        </button>
        <button type="button" className="icon-button" title="令牌与设置" aria-label="令牌与设置" onClick={onSettings}>
          <Settings2 />
        </button>
      </div>
      {details && <AccountDetails account={account} onClose={() => setDetails(false)} />}
    </header>
  )
}
