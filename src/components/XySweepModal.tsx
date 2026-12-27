import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Coins, Dices, Grid, Play, X } from 'lucide-react'
import type { StudioIpc } from '../lib/ipc'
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
  CostEstimate,
  GenerationRecipe,
  Snippet,
  XyParameter,
  XySweepSpec,
} from '../types/domain'

interface XySweepModalProps {
  recipe: GenerationRecipe
  snippets: Snippet[]
  client: StudioIpc
  busy: boolean
  submissionError: string
  onSubmitSweep: (spec: XySweepSpec) => void
  onClose: () => void
}

export function XySweepModal({
  recipe,
  snippets,
  client,
  busy,
  submissionError,
  onSubmitSweep,
  onClose,
}: XySweepModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const eff = computeEffectiveState(recipe)

  const [xParam, setXParam] = useState<XyParameter>('scale')
  const [xInput, setXInput] = useState('5.0, 7.0')
  const [enableY, setEnableY] = useState(true)
  const [yParam, setYParam] = useState<XyParameter>('sampler')
  const [yInput, setYInput] = useState('k_euler_ancestral, k_dpmpp_2m_sde')
  const [lockedSeed, setLockedSeed] = useState<number>(() =>
    recipe.seed ?? Math.floor(100000 + Math.random() * 899999),
  )
  const [estimate, setEstimate] = useState<CostEstimate | null>(null)
  const [remoteError, setRemoteError] = useState('')

  useEffect(() => {
    const el = dialogRef.current
    if (!el) return
    if (!el.open) el.showModal()
    return () => {
      if (el.open) el.close()
    }
  }, [])

  const xValues = useMemo(() => parseXyValues(xParam, xInput), [xParam, xInput])
  const yValues = useMemo(
    () => (enableY ? parseXyValues(yParam, yInput) : []),
    [enableY, yParam, yInput],
  )

  const cols = xValues.length
  const rows = enableY ? yValues.length : 1
  const totalCells = cols * rows

  const validationError = useMemo(() => {
    if (cols === 0) return '请至少为 X 轴填写 1 个测试取值。'
    if (enableY && yValues.length === 0) return '启用 Y 轴时请至少填写 1 个测试取值。'
    if (enableY && xParam === yParam) return 'X 轴与 Y 轴不能测试相同的参数维度。'
    if (totalCells > MAX_XY_CELLS) {
      return `XY 矩阵最多允许 ${MAX_XY_CELLS} 个单元格（当前 ${cols} × ${rows} = ${totalCells} 格），请缩减取值数量。`
    }
    const checkParamSupport = (param: XyParameter): string | null => {
      if (param === 'effort' && !isV5FullFamily(recipe.model)) {
        return 'Effort 算力对比仅适用于 V5 Full 模型。'
      }
      if (param === 'referenceStrength' && eff.activeReferenceCount === 0) {
        return '精准参考强度对比需要先启用至少 1 张精准参考图。'
      }
      if (param === 'vibeStrength' && (eff.vibesSuspended || eff.activeVibeCount === 0)) {
        return 'Vibe 强度对比需要在 V4.5 模型下启用至少 1 个活跃 Vibe。'
      }
      return null
    }
    return checkParamSupport(xParam) ?? (enableY ? checkParamSupport(yParam) : null) ?? ''
  }, [cols, rows, totalCells, enableY, xParam, yParam, yValues.length, recipe.model, eff])

  const spec = useMemo<XySweepSpec | null>(() => {
    if (validationError) return null
    return {
      recipe: { ...recipe, seed: lockedSeed, nSamples: 1 },
      x: { parameter: xParam, values: xValues },
      y: enableY ? { parameter: yParam, values: yValues } : null,
    }
  }, [validationError, recipe, lockedSeed, xParam, xValues, enableY, yParam, yValues])

  const costRecipe = useCostRecipe(recipe)
  useEffect(() => {
    if (!spec) {
      setEstimate(null)
      setRemoteError('')
      return
    }
    let cancelled = false
    setEstimate(null)
    setRemoteError('')
    const timer = window.setTimeout(() => {
      void client
        .estimateXyCost({ ...spec, recipe: { ...costRecipe, seed: lockedSeed, nSamples: 1 } })
        .then((est) => {
          if (!cancelled) setEstimate({ ...est, allowPaidSpendToken: null })
        })
        .catch((err) => {
          if (!cancelled) {
            setEstimate(null)
            setRemoteError(typeof err?.data === 'string' ? err.data : '参数格式有误，请检查数值范围。')
          }
        })
    }, PRICE_DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [spec, client, costRecipe, lockedSeed])

  function appendQuickToken(target: 'x' | 'y', token: string) {
    const setInput = target === 'x' ? setXInput : setYInput
    setInput((prev) => {
      // Keep each snippet ID on its own line even if the user adds more
      // lines later. Commas inside an existing multiline prompt are literal.
      if (token.startsWith('id:')) return [...parseXyValues('snippet', prev), token].join('\n')
      return prev.trim() ? `${prev.trim()}, ${token}` : token
    })
  }

  function renderQuickHelpers(param: XyParameter, target: 'x' | 'y') {
    if (param === 'sampler') {
      return (
        <div className="quick-chip-row">
          {SAMPLER_OPTIONS.map((s) => (
            <button
              key={s.value}
              type="button"
              className="chip-btn"
              onClick={() => appendQuickToken(target, s.value)}
            >
              + {s.label}
            </button>
          ))}
        </div>
      )
    }
    if (param === 'effort') {
      return (
        <div className="quick-chip-row">
          <button
            type="button"
            className="chip-btn"
            onClick={() => (target === 'x' ? setXInput('medium, high') : setYInput('medium, high'))}
          >
            一键填入 medium, high
          </button>
        </div>
      )
    }
    if (param === 'snippet' && snippets.length > 0) {
      return (
        <div className="quick-chip-row">
          {snippets.map((s) => (
            <button
              key={s.id}
              type="button"
              className="chip-btn"
              onClick={() => appendQuickToken(target, `id:${s.id}`)}
            >
              + {s.name}
            </button>
          ))}
        </div>
      )
    }
    return null
  }

  const activeError = validationError || remoteError

  return (
    <dialog
      ref={dialogRef}
      className="xy-dialog"
      aria-labelledby="xy-modal-heading"
      onCancel={(e) => {
        if (busy) e.preventDefault()
        else onClose()
      }}
      onClick={(e) => {
        if (!busy && e.target === dialogRef.current) onClose()
      }}
    >
      <div className="modal-body xy-fields">
        <header>
          <h2 id="xy-modal-heading">
            <Grid /> XY 变量对照矩阵 (上限 40 格)
          </h2>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            disabled={busy}
            aria-label="关闭 XY 矩阵配置"
          >
            <X />
          </button>
        </header>

        <div className="xy-seed-lock-row">
          <label htmlFor="xy-locked-seed">锁定共享对比种子 Seed</label>
          <div className="seed-input-group">
            <input
              id="xy-locked-seed"
              className="mono-input"
              type="text"
              inputMode="numeric"
              value={String(lockedSeed)}
              onChange={(e) => {
                const digits = e.target.value.replace(/\D/g, '').slice(0, 10)
                setLockedSeed(digits ? Number(digits) : 0)
              }}
            />
            <button
              type="button"
              className="icon-btn-sm"
              aria-label="更换共享随机种子"
              onClick={() => setLockedSeed(Math.floor(100000 + Math.random() * 899999))}
            >
              <Dices />
            </button>
          </div>
        </div>

        {/* X Axis */}
        <div className="xy-axis-box">
          <div className="two-col-fields">
            <div className="select-field">
              <label htmlFor="xy-x-param">X 轴变量 (列 Columns)</label>
              <select
                id="xy-x-param"
                value={xParam}
                onChange={(e) => setXParam(e.target.value as XyParameter)}
              >
                {XY_PARAMETER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            </div>
            <div className="axis-count-badge">
              <span className="meta-pill mono-token">X = {cols} 列</span>
            </div>
          </div>

          <textarea
            id="xy-x-values"
            aria-label="X 轴取值列表"
            rows={2}
            placeholder={XY_PARAMETER_OPTIONS.find((o) => o.value === xParam)?.placeholder}
            value={xInput}
            onChange={(e) => setXInput(e.target.value)}
          />
          {renderQuickHelpers(xParam, 'x')}
        </div>

        {/* Y Axis */}
        <div className="xy-axis-box">
          <div className="field-row-header">
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={enableY}
                onChange={(e) => setEnableY(e.target.checked)}
              />
              <span>启用 Y 轴变量 (行 Rows · 二维矩阵)</span>
            </label>
            {enableY && <span className="meta-pill mono-token">Y = {rows} 行</span>}
          </div>

          {enableY && (
            <>
              <div className="select-field">
                <label htmlFor="xy-y-param">Y 轴变量</label>
                <select
                  id="xy-y-param"
                  value={yParam}
                  onChange={(e) => setYParam(e.target.value as XyParameter)}
                >
                  {XY_PARAMETER_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>
              <textarea
                id="xy-y-values"
                aria-label="Y 轴取值列表"
                rows={2}
                placeholder={XY_PARAMETER_OPTIONS.find((o) => o.value === yParam)?.placeholder}
                value={yInput}
                onChange={(e) => setYInput(e.target.value)}
              />
              {renderQuickHelpers(yParam, 'y')}
            </>
          )}
        </div>
      </div>

      <div className="modal-body xy-actions">
        {/* Live Grid Dimension & Cost Summary */}
        <div className="xy-summary-bar">
          <div className="xy-grid-stat">
            <span>矩阵规模：</span>
            <strong className={totalCells > MAX_XY_CELLS ? 'danger-text' : 'mono-readout'}>
              {cols} × {rows} = {totalCells} / {MAX_XY_CELLS} 格
            </strong>
          </div>
          {estimate && (
            <div className={`cost-badge ${estimate.totalAnlas === 0 ? 'free' : 'paid'}`}>
              <Coins />
              {estimate.totalAnlas === 0 ? (
                <span>0 Anlas · Opus 免费</span>
              ) : (
                <span>预计总消耗 <b>{estimate.totalAnlas}</b> Anlas</span>
              )}
            </div>
          )}
        </div>

        {(activeError || submissionError) && (
          <div className="inline-banner danger" role="alert">
            <AlertTriangle />
            <span>{activeError || submissionError}</span>
          </div>
        )}

        <footer className="guardrail-footer">
          <button type="button" className="outline" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || !spec || !estimate || Boolean(activeError)}
            onClick={() => spec && onSubmitSweep(spec)}
          >
            <Play /> 提交 XY 矩阵扫描 ({totalCells} 格)
          </button>
        </footer>
      </div>
    </dialog>
  )
}
