import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, Coins, Dices, Grid, Play, Plus, RefreshCw, X } from 'lucide-react'
import { billedDimensions, formatCount } from '../lib/billing'
import { errorMessage, type StudioIpc } from '../lib/ipc'
import { PRICE_DEBOUNCE_MS, useCostRecipe } from '../lib/useCostRecipe'
import {
  computeEffectiveState,
  isV5FullFamily,
  MAX_XY_CELLS,
  parseXyValues,
  SAMPLER_OPTIONS,
  XY_PARAMETER_OPTIONS,
} from '../lib/recipe'
import type {
  AccountState,
  CostEstimate,
  GenerationRecipe,
  Snippet,
  XyParameter,
  XySweepSpec,
} from '../types/domain'
import { XyCostSummary } from './XyCostSummary'

interface XySweepModalProps {
  recipe: GenerationRecipe
  snippets: Snippet[]
  client: StudioIpc
  account?: AccountState | null
  quoteRevision?: number
  guarded?: boolean
  busy: boolean
  submissionError: string
  onSubmitSweep: (spec: XySweepSpec) => void
  onClose: () => void
}

const RANGE_EXAMPLES: Partial<Record<XyParameter, string>> = {
  scale: '4-8:2',
  steps: '16-28:6',
  referenceStrength: '0.2-0.8:0.2',
  vibeStrength: '0.2-0.8:0.2',
}

function useAxis(initial: XyParameter, text: string) {
  const [parameter, select] = useState(initial)
  const [drafts, setDrafts] = useState<Partial<Record<XyParameter, string>>>({ [initial]: text })
  const input = drafts[parameter] ?? ''
  const values = useMemo(() => parseXyValues(parameter, input), [parameter, input])
  const edit = (next: string) => setDrafts((prev) => ({ ...prev, [parameter]: next }))
  return { parameter, select, input, values, edit }
}

function AxisEditor({ axis, snippets, enabled = true, toggle }: {
  axis: ReturnType<typeof useAxis>
  snippets: Snippet[]
  enabled?: boolean
  toggle?: (enabled: boolean) => void
}) {
  const { parameter, input, values, edit } = axis
  const name = toggle ? 'Y' : 'X'
  const prefix = 'xy-' + name.toLowerCase()
  const hint = XY_PARAMETER_OPTIONS.find((option) => option.value === parameter)?.placeholder
  const count = enabled ? values.length : 1
  const range = RANGE_EXAMPLES[parameter]

  function toggleSampler(value: string) {
    const index = values.indexOf(value)
    const next = index < 0 ? [...values, value] : values.filter((_, i) => i !== index)
    edit(next.join(', '))
  }

  return (
    <div className="xy-axis-box">
      <div className="xy-axis-title">
        {toggle ? (
          <label className="checkbox-row">
            <input type="checkbox" aria-label="启用 Y 轴变量 (行 Rows · 二维矩阵)" checked={enabled}
              onChange={(e) => toggle(e.target.checked)} />
            启用 Y 轴
          </label>
        ) : <label htmlFor="xy-x-param">X 轴变量</label>}
        <span>{count > MAX_XY_CELLS ? `${MAX_XY_CELLS}+` : count} {toggle ? '行' : '列'}</span>
      </div>
      {enabled ? (
        <>
          <select
            id={prefix + '-param'}
            aria-label={toggle ? 'Y 轴变量' : 'X 轴变量 (列 Columns)'}
            value={parameter}
            onChange={(e) => axis.select(e.target.value as XyParameter)}
          >
            {XY_PARAMETER_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <textarea
            id={prefix + '-values'}
            aria-label={name + ' 轴取值列表'}
            rows={2}
            placeholder={hint}
            value={input}
            onChange={(e) => edit(e.target.value)}
          />
          {parameter === 'snippet' && (
            <p>每行一项可保留词条内的逗号。用 id: 引用素材，用 text: 指定原文。</p>
          )}
          {range ? (
            <p>用逗号或换行分隔，也可输入范围，例如 {range}。</p>
          ) : (
            <div className="xy-suggestions">
              {parameter === 'sampler' && SAMPLER_OPTIONS.map((option) => {
                const selected = values.includes(option.value)
                return (
                  <button key={option.value} type="button" className="chip-btn" aria-pressed={selected}
                    onClick={() => toggleSampler(option.value)}>
                    {selected ? <Check /> : <Plus />} {option.label}
                  </button>
                )
              })}
              {parameter === 'effort' && (
                <button type="button" className="chip-btn" onClick={() => edit('medium, high')}>
                  一键填入 medium, high
                </button>
              )}
              {parameter === 'snippet' && snippets.map((snippet) => (
                <button key={snippet.id} type="button" className="chip-btn"
                  onClick={() => edit([...values, 'id:' + snippet.id].join('\n'))}>
                  + {snippet.name}
                </button>
              ))}
            </div>
          )}
        </>
      ) : <p>只比较 X 轴取值。重新启用 Y 轴可恢复本次输入。</p>}
    </div>
  )
}

function randomSeed() {
  return String(Math.floor(Math.random() * 0xffffffff))
}

function quoteError(err: unknown) {
  const reason = (err as { data?: unknown } | null)?.data
  if (reason === 'Unsupported XY sampler') return '采样器名称无效，可用快捷按钮添加。'
  if (reason === 'XY scale must be non-negative') return 'CFG 引导系数不能为负。'
  if (reason === 'XY steps must be in 1..=50') return '采样步数应为 1 到 50 的整数。'
  if (reason === 'XY effort must be high or medium') return '算力档位应为 high 或 medium。'
  if (reason === 'Expected a finite XY value') return '请输入有效数值，用逗号或换行分隔。'
  if (reason === 'Empty XY snippet' || reason === 'Empty XY snippet ID') return '请输入词条正文或引用有效的词条。'
  if (reason === 'XY snippet') return '找不到引用的词条，请重新选择。'
  return errorMessage(err)
}

export function XySweepModal({
  recipe,
  snippets,
  client,
  account,
  quoteRevision,
  guarded = true,
  busy,
  submissionError,
  onSubmitSweep,
  onClose,
}: XySweepModalProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const x = useAxis('scale', '5.0, 7.0')
  const y = useAxis('sampler', 'k_euler_ancestral, k_dpmpp_2m_sde')
  const [enableY, setEnableY] = useState(true)
  const [seed, setSeed] = useState(() => recipe.seed === null ? randomSeed() : String(recipe.seed))
  const [retry, setRetry] = useState(0)
  const [result, setResult] = useState<{
    request: XySweepSpec
    estimate: CostEstimate | null
    error: string
  } | null>(null)

  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])

  const cols = x.values.length
  const rows = enableY ? y.values.length : 1
  const totalCells = cols * rows
  // Range expansion stops just above the limit. Don't show a truncated count
  // as the exact number of generations implied by a longer range.
  const overflow = cols > MAX_XY_CELLS || rows > MAX_XY_CELLS
  const countLabel = overflow ? `超过 ${MAX_XY_CELLS} 格` : `${totalCells} 格`
  const eff = computeEffectiveState(recipe)
  const { width, height } = billedDimensions(recipe)
  const validSeed = /^\d{1,10}$/.test(seed)

  function validate() {
    if (!validSeed) return '共享种子应为 1 到 10 位数字。'
    if (enableY && x.parameter === y.parameter) return 'X 轴与 Y 轴不能测试相同的参数维度。'
    for (const param of [x.parameter, enableY ? y.parameter : null]) {
      if (param === 'effort' && !isV5FullFamily(recipe.model)) return 'Effort 算力对比仅适用于 V5 Full 模型。'
      if (param === 'referenceStrength' && eff.activeReferenceCount === 0) return '精准参考强度对比需要先启用至少 1 张精准参考图。'
      if (param === 'vibeStrength' && (eff.vibesSuspended || eff.activeVibeCount === 0)) {
        return 'Vibe 强度对比需要在 V4.5 模型下启用至少 1 个活跃 Vibe。'
      }
    }
    if (cols === 0) return '请至少为 X 轴填写 1 个测试取值。'
    if (rows === 0) return '启用 Y 轴时请至少填写 1 个测试取值。'
    if (totalCells > MAX_XY_CELLS) {
      return `XY 矩阵最多允许 ${MAX_XY_CELLS} 个单元格，请缩减取值数量。`
    }
    return ''
  }

  const validationError = validate()
  const spec = useMemo<XySweepSpec | null>(() => validationError ? null : ({
    recipe: { ...recipe, seed: Number(seed), nSamples: 1 },
    x: { parameter: x.parameter, values: x.values },
    y: enableY ? { parameter: y.parameter, values: y.values } : null,
  }), [validationError, recipe, seed, x.parameter, x.values, enableY, y.parameter, y.values])

  // A new account, cache revision or edit must invalidate the old price during
  // render itself. The reduced IPC request is never submitted for generation.
  const costRecipe = useCostRecipe(recipe)
  const snippetSource = x.parameter === 'snippet' || (enableY && y.parameter === 'snippet') ? snippets : null
  const request = useMemo(() => spec && ({
    ...spec, recipe: { ...costRecipe, seed: spec.recipe.seed, nSamples: 1 },
  }), [spec, costRecipe, client, account, quoteRevision, snippetSource, retry])

  useEffect(() => {
    if (!request) return
    let cancelled = false
    const timer = window.setTimeout(async () => {
      try {
        const { totalAnlas, lineItems } = await client.estimateXyCost(request)
        if (!cancelled) setResult({ request, estimate: { totalAnlas, lineItems, allowPaidSpendToken: null }, error: '' })
      } catch (err) {
        if (!cancelled) setResult({ request, estimate: null, error: quoteError(err) })
      }
    }, PRICE_DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [client, request])

  const current = result?.request === request ? result : null
  const estimate = current?.estimate
  const activeError = validationError || current?.error || submissionError
  const insufficient = estimate && account && !account.stale && account.anlasBalance < estimate.totalAnlas
  const showSpendNote = Boolean(estimate && (!guarded || insufficient))

  return (
    <dialog
      ref={dialog}
      className="spend-dialog xy-dialog"
      aria-labelledby="xy-modal-heading"
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) onClose()
      }}
      onClick={(e) => {
        if (!busy && e.target === dialog.current) onClose()
      }}
    >
      <header className="spend-header">
        <h2 id="xy-modal-heading"><Grid /> XY 变量对照矩阵 <span>(上限 {MAX_XY_CELLS} 格)</span></h2>
        <button type="button" className="icon-button" onClick={onClose} disabled={busy} aria-label="关闭 XY 矩阵配置">
          <X />
        </button>
      </header>

      <div className="spend-scroll">
        <fieldset disabled={busy} className="xy-fields">
          <div className="xy-seed-lock-row">
            <label htmlFor="xy-locked-seed">锁定共享对比种子 Seed</label>
            <input
              id="xy-locked-seed"
              className="mono-input"
              type="text"
              inputMode="numeric"
              value={seed}
              aria-invalid={!validSeed}
              onChange={(e) => setSeed(e.target.value.trim())}
            />
            <button type="button" className="icon-btn-sm" aria-label="更换共享随机种子" onClick={() => setSeed(randomSeed())}>
              <Dices />
            </button>
            <span>{width} × {height} · 每格单独生成 1 张</span>
          </div>
          <div className="xy-axis-pair">
            <AxisEditor axis={x} snippets={snippets} />
            <AxisEditor axis={y} snippets={snippets} enabled={enableY} toggle={setEnableY} />
          </div>
        </fieldset>
        {estimate && spec ? <XyCostSummary spec={spec} estimate={estimate} account={account} />
          : request && !current?.error && (
            <p className="xy-quote-placeholder">正在核对基础减免与参考附加费…</p>
          )}
      </div>

      <footer className="spend-footer xy-actions">
        {activeError && (
          <div className="inline-banner danger" role="alert">
            <AlertTriangle />
            <span>{activeError}</span>
            {current?.error && (
              <button type="button" className="chip-btn" disabled={busy} onClick={() => setRetry((v) => v + 1)}>
                <RefreshCw /> 重新预估
              </button>
            )}
          </div>
        )}
        {showSpendNote && (
          <p className="inline-banner amber" id="xy-spend-note" role="status">
            <AlertTriangle />
            <span>
              {insufficient && '余额低于本次预估，提交后可能被服务端拒绝。'}
              {!guarded && '扣费保护已关，提交时不会再次确认。'}
            </span>
          </p>
        )}
        <div className="xy-summary-bar" role="status" aria-label="矩阵费用预估">
          <span>{!overflow && `${cols} × ${rows} = `}{countLabel}</span>
          {estimate ? (
            <strong className={estimate.totalAnlas === 0 ? 'xy-discount' : 'xy-charged'}>
              <Coins />
              {estimate.totalAnlas === 0 ? '预计免费 · 0 Anlas' : `预计总消耗 ${formatCount(estimate.totalAnlas)} Anlas`}
            </strong>
          ) : <strong>{validationError || current?.error ? '暂无法预估' : '正在预估…'}</strong>}
        </div>
        <button type="button" className="outline" disabled={busy} onClick={onClose}>取消</button>
        <button
          type="button"
          className="primary"
          disabled={busy || !spec || !estimate}
          aria-describedby={showSpendNote ? 'xy-spend-note' : undefined}
          onClick={(event) => {
            if (event.detail > 1 || busy || !spec || !estimate) return
            onSubmitSweep(spec)
          }}
        >
          <Play /> 提交 XY 矩阵扫描 ({countLabel})
        </button>
      </footer>
    </dialog>
  )
}
