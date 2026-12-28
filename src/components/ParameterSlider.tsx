import type { ReactNode } from 'react'

interface ParameterSliderProps {
  id: string
  label: string
  name?: string
  value: number
  min: number
  max: number
  step: number
  precision?: number
  disabled?: boolean
  paid?: boolean
  hint?: ReactNode
  onChange: (value: number) => void
}

export function ParameterSlider({
  id, label, name, value, min, max, step, precision = 2, disabled, paid, hint, onChange,
}: ParameterSliderProps) {
  return (
    <div className={`parameter-slider${paid ? ' is-paid' : ''}`}>
      <div className="field-row-header">
        <label htmlFor={id}>{label}</label>
        {hint && <span className="parameter-caption" id={`${id}-hint`}>{hint}</span>}
        <span className="parameter-number">{value.toFixed(precision)}</span>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        aria-label={name}
        aria-describedby={hint ? `${id}-hint` : undefined}
        value={value}
        onChange={(event) => onChange(event.target.valueAsNumber)}
      />
    </div>
  )
}
