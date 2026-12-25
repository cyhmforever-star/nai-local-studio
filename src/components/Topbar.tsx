import {
  Coins, Crown, FolderOpen, Images, PanelsTopLeft, Settings2, ShieldCheck,
} from 'lucide-react'
import logo from '../studio.svg'
import type { BootstrapState, UsageBatteryState } from '../types/domain'

export type View = 'workbench' | 'gallery'

interface Props {
  state: BootstrapState
  busy: boolean
  refreshing: boolean
  view: View
  onView: (view: View) => void
  onSettings: () => void
  onToggleGuardrail: () => void
}

function Battery({ usage }: { usage?: UsageBatteryState }) {
  const percent = usage?.percent ?? null
  const label = percent !== null ? `${Math.round(percent)}%`
    : usage?.available == null ? '—' : usage.available ? '可用' : '耗尽'
  const detail = [`V5 Usage Battery · ${label}`]
  if (usage?.available === false) detail.push('免费额度已耗尽')
  if (usage?.purchasedPercent) detail.push(`另购 ${usage.purchasedPercent}%`)
  if (usage?.timeUntilNextPercent) detail.push(`下次充电还需 ${usage.timeUntilNextPercent} 秒`)

  return (
    <span className={`battery ${usage?.available === false ? 'empty' : ''}`}
      title={detail.join(' · ')} aria-label={detail[0]}>
      <svg viewBox="0 0 24 14" width="23" height="14" fill="none" aria-hidden="true">
        <rect x=".8" y=".8" width="19" height="12.4" rx="3" stroke="currentColor" strokeWidth="1.6" />
        <path stroke="currentColor" strokeWidth="2" strokeLinecap="round" d="M22.5 5.5v3" />
        <rect x="3" y="3" width={14.5 * Math.min(100, Math.max(0, percent ?? 0)) / 100}
          height="8" rx="1" fill="currentColor" />
      </svg>
      V5 {label}
    </span>
  )
}

export function Topbar({ state, busy, refreshing, view, onView, onSettings, onToggleGuardrail }: Props) {
  const { account, settings } = state
  const guarded = settings.anlasGuardrailEnabled
  const breakdown = account
    ? `订阅 ${account.fixedTrainingStepsLeft} + 购买 ${account.purchasedTrainingSteps}`
    : '连接后显示 Anlas 余额'
  const archive = settings.archiveDir || '未选择'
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
      </nav>
      <div className="meters" aria-live="polite">
        <span className={`connection ${account ? 'online' : ''}`}>
          <span className="dot" /> {refreshing ? '连接中' : account ? '已连接' : '未连接'}
        </span>
        {account?.isOpus && <span className="opus"><Crown /> Opus</span>}
        {account && !account.isOpus && <span className="tier">Tier {account.tier}</span>}
        <span className="balance" title={breakdown}>
          <Coins /> <b>{account ? account.anlasBalance.toLocaleString('en-US') : '—'}</b> Anlas
        </span>
        <Battery usage={account?.usageBattery} />
      </div>
      <div className="actions">
        <button type="button" className="guardrail" role="switch" aria-label="Anlas Guardrail"
          aria-checked={guarded} disabled={busy} onClick={onToggleGuardrail}
          title={guarded ? '付费前需要确认' : '支出保护已关闭'}>
          <ShieldCheck /> <span>Anlas 保护</span><span className="switch" />
        </button>
        <button type="button" className="icon-button folder" onClick={onSettings}
          title={`PNG 归档目录 · ${archive}`} aria-label={`归档目录 · ${archive}`}>
          <FolderOpen />{settings.archiveDir && <span className="dot" />}
        </button>
        <button type="button" className="icon-button" title="令牌与设置" aria-label="令牌与设置" onClick={onSettings}>
          <Settings2 />
        </button>
      </div>
    </header>
  )
}
