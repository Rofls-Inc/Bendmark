import { useState } from 'react'
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import type { StepResult } from '../api/types'
import { anyAbove, overflowDot, overflowNote, shownFormatter, withShown } from './axisOverflow'
import { axisProps, gridProps, legendProps, thresholdLabel, tooltipProps } from './chartStyle'
import { P99_THRESHOLD_MS, formatNumber, p99Axis, rpsAxis, toChartPoints, type ChartPoint } from '../run/view'

interface Props {
  steps: StepResult[]
  limitRps?: number | null
  desktop?: boolean
  failedRps?: number
  limitConfirmed?: boolean | null
}

// syncId связывает подсказки: наведение на ступень показывает её на обоих графиках
const SYNC_ID = 'performance'
const margin = { top: 16, right: 16, bottom: 0, left: 0 }
const tooltipLabel = (value: unknown) => `Нагрузка ${value} запр/с`

// Два графика на общей оси нагрузки. Пропускная включает и неуспешные попытки.
export function PerformanceChart({ steps, limitRps, desktop = false, failedRps, limitConfirmed }: Props) {
  const [selectedRps, setSelectedRps] = useState<number | null>(null)
  const points = toChartPoints(steps)
  const rps = rpsAxis(points)
  const p99 = p99Axis(points)
  const latency = withShown(points, ['p99'], p99)
  const above = anyAbove(points, ['p99'], p99)
  const selected = desktop ? points.find((point) => point.target === selectedRps) : undefined
  const selectStep = desktop ? ({ activeLabel }: { activeLabel?: string | number }) => {
    const target = Number(activeLabel)
    if (points.some((point) => point.target === target))
      setSelectedRps((current) => current === target ? null : target)
  } : undefined
  const markers = desktop && (
    <>
      {failedRps != null && (
        <ReferenceLine x={failedRps} stroke="var(--bad)" strokeDasharray="2 4"
          label={{
            value: 'отказ', fill: 'var(--bad)', fontSize: 11,
            position: failedRps === points[0]?.target ? 'insideTopLeft' : 'insideTopRight',
          }} />
      )}
      {selected && selected.target !== failedRps && selected.target !== limitRps && (
        <ReferenceLine x={selected.target} stroke="var(--text-2)" strokeDasharray="2 4" />
      )}
    </>
  )
  const limitLabel = desktop && limitConfirmed === false ? 'оценка предела' : 'предел'
  const throughputPlot = (
    <section className="performance-plot">
      <h3>Пропускная способность</h3>
      <ResponsiveContainer width="100%" height={220}>
        <LineChart data={points} margin={margin} syncId={SYNC_ID} onClick={selectStep}>
          <CartesianGrid {...gridProps} />
          {xAxis(points)}
          <YAxis
            domain={rps.domain}
            ticks={rps.ticks}
            {...axisProps}
            width={56}
            label={axisLabel('запр/с', 'var(--series-throughput)')}
          />
          <Tooltip {...tooltipProps} labelFormatter={tooltipLabel} />
          <Legend {...legendProps} />
          {limitLine(limitRps, limitLabel)}
          {markers}
          <Line
            dataKey="target"
            name="целевая нагрузка"
            stroke="var(--series-target)"
            strokeDasharray="3 3"
            dot={false}
            isAnimationActive={false}
          />
          <Line
            dataKey="throughput"
            name="пропускная, запр/с"
            stroke="var(--series-throughput)"
            strokeWidth={2}
            isAnimationActive={false}
          />
        </LineChart>
      </ResponsiveContainer>
    </section>
  )
  const latencyPlot = (
    <section className="performance-plot">
      <h3>Задержка p99</h3>
      <ResponsiveContainer width="100%" height={200}>
        <LineChart data={latency} margin={margin} syncId={SYNC_ID} onClick={selectStep}>
          <CartesianGrid {...gridProps} />
          {xAxis(points)}
          <YAxis
            domain={p99.domain}
            ticks={p99.ticks}
            {...axisProps}
            width={56}
            label={axisLabel('p99, мс', 'var(--series-p99)')}
          />
          <Tooltip {...tooltipProps} labelFormatter={tooltipLabel} formatter={shownFormatter(p99)} />
          <Legend {...legendProps} />
          <ReferenceLine
            y={P99_THRESHOLD_MS}
            stroke="var(--bad)"
            strokeDasharray="4 4"
            label={{ value: `порог ${P99_THRESHOLD_MS} мс`, ...thresholdLabel }}
          />
          {limitLine(limitRps, desktop ? limitLabel : undefined)}
          {markers}
          <Line
            dataKey="p99Shown"
            name="p99, мс"
            stroke="var(--series-p99)"
            strokeWidth={2}
            dot={overflowDot('p99', p99, 'var(--series-p99)')}
            connectNulls={false}
            isAnimationActive={false}
          />
        </LineChart>
      </ResponsiveContainer>
      {above && <p className="hint">{overflowNote(p99)}</p>}
    </section>
  )

  return (
    <div className={desktop ? 'report-plots' : undefined}>
      {desktop ? <>{latencyPlot}{throughputPlot}</> : <>{throughputPlot}{latencyPlot}</>}
      {desktop && (
        <p className="hint report-chart-selection" aria-live="polite">
          {selected ? `Выбрано: ${formatNumber(selected.target, 3)} запр/с · p99 ${selected.p99 === null
            ? '—' : `${formatNumber(selected.p99, 1)} мс`} · пропускная ${formatNumber(selected.throughput, 1)} запр/с`
            : 'Нажмите на ступень, чтобы отметить её на обоих графиках.'}
        </p>
      )}
    </div>
  )
}

function xAxis(points: ChartPoint[]) {
  return (
    <XAxis
      dataKey="target"
      type="number"
      domain={['dataMin', 'dataMax']}
      ticks={points.map((p) => p.target)}
      {...axisProps}
    />
  )
}

function axisLabel(value: string, color: string) {
  return { value, angle: -90, position: 'insideLeft', fill: color, fontSize: 11 } as const
}

function limitLine(limitRps: number | null | undefined, label?: string) {
  if (limitRps == null)
    return null
  return (
    <ReferenceLine
      x={limitRps}
      stroke="var(--accent)"
      label={label ? { value: label, fill: 'var(--accent)', fontSize: 11, position: 'insideBottomRight' } : undefined}
    />
  )
}
