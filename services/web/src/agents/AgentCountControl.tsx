import { useId, type CSSProperties } from 'react'

export function AgentCountControl({ value, max, disabled, onChange }: { value: number; max: number; disabled?: boolean; onChange: (value: number) => void }) {
  const id = useId()
  const fill = max > 1 ? (value - 1) / (max - 1) * 100 : 100
  return <div className="agent-count-control">
    <div className="agent-selection"><label htmlFor={id}>Число активных агентов</label><div className="agent-stepper">
      <button type="button" aria-label="Уменьшить число агентов" disabled={disabled || value <= 1} onClick={() => onChange(value - 1)}>−</button>
      <output htmlFor={id}>{value}<small> / {max}</small></output>
      <button type="button" aria-label="Увеличить число агентов" disabled={disabled || value >= max} onClick={() => onChange(value + 1)}>+</button>
    </div></div>
    <input id={id} className="agent-count-slider" type="range" min={1} max={max} step={1} value={value}
      style={{ '--agent-fill': `${fill}%` } as CSSProperties} disabled={disabled || max === 1} onChange={event => onChange(Number(event.target.value))} />
    <div className="agent-range-label"><span>1 агент</span><span>{max} подготовлено</span></div>
    <div className="agent-presets">{[...new Set([1, 2, 4, 8, max])].filter(n => n <= max).map(n =>
      <button type="button" key={n} aria-pressed={value === n} disabled={disabled} onClick={() => onChange(n)}>{n === max ? `Все · ${n}` : n}</button>)}</div>
  </div>
}
