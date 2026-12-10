import { useId } from 'react'
import {
  Area,
  CartesianGrid,
  ComposedChart,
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
  selectedRps?: number | null
  onSelectRps?: (rps: number | null) => void
}

// syncId связывает подсказки: наведение на ступень показывает её на обоих графиках
const SYNC_ID = 'performance'
const margin = { top: 16, right: 16, bottom: 0, left: 0 }
const reportMargin = { top: 8, right: 18, bottom: 0, left: 3 }
const tooltipLabel = (value: unknown) => `Нагрузка ${value} запр/с`

// Два графика на общей оси нагрузки. Пропускная включает и неуспешные попытки.
export function PerformanceChart({ steps, limitRps, desktop = false, failedRps, limitConfirmed,
  selectedRps, onSelectRps }: Props) {
  const fillId = useId()
  const points = toChartPoints(steps)
  const rps = rpsAxis(points)
  const p99 = p99Axis(points, P99_THRESHOLD_MS, { fullRange: desktop })
  const latency = desktop ? points : withShown(points, ['p99'], p99)
  const above = !desktop && anyAbove(points, ['p99'], p99)
  const Chart = desktop ? ComposedChart : LineChart
  const chartMargin = desktop ? reportMargin : margin
  const chartTooltipLabel = desktop ? (value: unknown) => `Нагрузка ${value} запросов/с` : tooltipLabel
  const selected = desktop ? points.find((point) => point.target === selectedRps) : undefined
  const selectStep = desktop && onSelectRps ? ({ activeLabel }: { activeLabel?: string | number }) => {
    const target = Number(activeLabel)
    if (points.some((point) => point.target === target))
      onSelectRps(selectedRps === target ? null : target)
  } : undefined
  const markers = desktop && (
    <>
      {failedRps != null && (
        <ReferenceLine x={failedRps} stroke="var(--bad)" strokeDasharray="2 4" />
      )}
      {selected && selected.target !== failedRps && selected.target !== limitRps && (
        <ReferenceLine x={selected.target} stroke="var(--text-2)" strokeDasharray="2 4" />
      )}
    </>
  )
  const limitLabel = desktop && limitConfirmed === false ? 'оценка предела' : 'предел'
  const markerLabels = (
    <>
      {limitRps != null && (
        <li className="plot-key-limit">{limitConfirmed === false ? 'Оценка предела' : 'Предел'} · {formatNumber(limitRps, 3)} запросов/с</li>
      )}
      {failedRps != null && (
        <li className="plot-key-failure">Отказ · {formatNumber(failedRps, 3)} запросов/с</li>
      )}
    </>
  )
  const throughputSeries = {
    dataKey: 'throughput', name: desktop ? 'Пропускная, запросов/с' : 'пропускная, запр/с',
    stroke: 'var(--series-throughput)', strokeWidth: 2, isAnimationActive: false,
  }
  const latencySeries = {
    dataKey: desktop ? 'p99' : 'p99Shown', name: 'p99, мс', stroke: 'var(--series-p99)', strokeWidth: 2,
    dot: desktop || overflowDot('p99', p99, 'var(--series-p99)'), connectNulls: false, isAnimationActive: false,
  }
  const throughputPlot = (
    <section className="performance-plot">
      <h3>Пропускная способность</h3>
      {desktop && <div className="report-plot-unit">Запросов/с</div>}
      <ResponsiveContainer width="100%" height={desktop ? 216 : 220}>
        <Chart data={points} margin={chartMargin} syncId={SYNC_ID} onClick={selectStep}>
          <CartesianGrid {...gridProps} />
          {xAxis(points, desktop)}
          <YAxis
            domain={rps.domain}
            ticks={rps.ticks}
            {...axisProps}
            width={desktop ? 44 : 56}
            label={desktop ? undefined : axisLabel('запр/с', 'var(--series-throughput)')}
          />
          <Tooltip {...tooltipProps} labelFormatter={chartTooltipLabel} />
          {!desktop && <Legend {...legendProps} />}
          {desktop && (
            <defs>
              <linearGradient id={`${fillId}-throughput`} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0%" stopColor="var(--series-throughput)" stopOpacity={0.09} />
                <stop offset="100%" stopColor="var(--series-throughput)" stopOpacity={0.02} />
              </linearGradient>
            </defs>
          )}
          <Line
            dataKey="target"
            name="целевая нагрузка"
            stroke="var(--series-target)"
            strokeDasharray="3 3"
            dot={false}
            isAnimationActive={false}
          />
          {desktop
            ? <Area {...throughputSeries} fill={`url(#${fillId}-throughput)`} dot />
            : <Line {...throughputSeries} />}
          {limitLine(limitRps, desktop ? undefined : limitLabel)}
          {markers}
        </Chart>
      </ResponsiveContainer>
      {desktop && (
        <PlotLegend>
          <li className="plot-key-throughput">Пропускная</li>
          <li className="plot-key-target">Целевая нагрузка</li>
          {markerLabels}
        </PlotLegend>
      )}
    </section>
  )
  const latencyPlot = (
    <section className="performance-plot">
      <h3>Задержка p99</h3>
      {desktop && <div className="report-plot-unit">p99, мс</div>}
      <ResponsiveContainer width="100%" height={desktop ? 216 : 200}>
        <Chart data={latency} margin={chartMargin} syncId={SYNC_ID} onClick={selectStep}>
          <CartesianGrid {...gridProps} />
          {xAxis(points, desktop)}
          <YAxis
            domain={p99.domain}
            ticks={p99.ticks}
            {...axisProps}
            width={desktop ? 44 : 56}
            label={desktop ? undefined : axisLabel('p99, мс', 'var(--series-p99)')}
          />
          <Tooltip {...tooltipProps} labelFormatter={chartTooltipLabel} formatter={shownFormatter(p99)} />
          {!desktop && <Legend {...legendProps} />}
          {desktop ? (
            <>
              <defs>
                <linearGradient id={`${fillId}-latency`} x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0%" stopColor="var(--series-p99)" stopOpacity={0.10} />
                  <stop offset="100%" stopColor="var(--series-p99)" stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <Area {...latencySeries} fill={`url(#${fillId}-latency)`} />
            </>
          ) : <Line {...latencySeries} />}
          <ReferenceLine
            y={P99_THRESHOLD_MS}
            stroke="var(--bad)"
            strokeDasharray="4 4"
            label={desktop ? undefined : { value: `порог ${P99_THRESHOLD_MS} мс`, ...thresholdLabel }}
          />
          {limitLine(limitRps)}
          {markers}
        </Chart>
      </ResponsiveContainer>
      {desktop && (
        <PlotLegend>
          <li className="plot-key-latency">Задержка p99</li>
          <li className="plot-key-threshold">Порог · {P99_THRESHOLD_MS} мс</li>
          {markerLabels}
        </PlotLegend>
      )}
      {above && <p className="hint">{overflowNote(p99)}</p>}
    </section>
  )

  return (
    <div className={desktop ? 'report-plots' : undefined}>
      {desktop ? <>{latencyPlot}{throughputPlot}</> : <>{throughputPlot}{latencyPlot}</>}
      {desktop && (
        <p className="hint report-chart-selection" aria-live="polite">
          {selected ? `Выбрано: ${formatNumber(selected.target, 3)} запросов/с · p99 ${selected.p99 === null
            ? '—' : `${formatNumber(selected.p99, 1)} мс`} · пропускная ${formatNumber(selected.throughput, 1)} запросов/с`
            : 'Нажмите на график, чтобы выделить ступень в таблице.'}
        </p>
      )}
    </div>
  )
}

function PlotLegend({ children }: { children: React.ReactNode }) {
  return (
    <footer className="report-plot-footer">
      <p className="report-plot-axis">Нагрузка, запросов/с</p>
      <ul className="report-plot-legend">{children}</ul>
    </footer>
  )
}

function xAxis(points: ChartPoint[], desktop: boolean) {
  return (
    <XAxis
      dataKey="target"
      type="number"
      domain={['dataMin', 'dataMax']}
      ticks={points.map((p) => p.target)}
      padding={desktop ? { left: 8, right: 8 } : undefined}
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
      label={label ? { value: label, fill: 'var(--accent)', fontSize: 11,
        position: 'insideBottomRight' } : undefined}
    />
  )
}
