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
import { P99_THRESHOLD_MS, latencyAxis, rpsAxis, toChartPoints, toLatencyPoints } from '../run/view'

interface Props {
  steps: StepResult[]
  // Нагрузка всех ступеней сценария: ось сразу на весь прогон, будущие ступени пустые
  plannedTargets: number[]
  desktop?: boolean
}

const tooltipLabel = (value: unknown) => `Нагрузка ${value} запр/с`

function xAxis(plannedTargets: number[]) {
  return (
    <XAxis
      dataKey="target"
      type="number"
      domain={[Math.min(...plannedTargets), Math.max(...plannedTargets)]}
      ticks={plannedTargets}
      {...axisProps}
    />
  )
}

// Задержка по ступеням: p50, p90, p99 и порог отказа
export function LatencyChart({ steps, plannedTargets, desktop = false }: Props) {
  const points = toLatencyPoints(steps)
  const axis = latencyAxis(points, P99_THRESHOLD_MS, true)
  const shown = withShown(points, ['p50', 'p90', 'p99'], axis)
  const above = anyAbove(points, ['p50', 'p90', 'p99'], axis)

  return (
    <div>
      <ResponsiveContainer width="100%" height={desktop ? 220 : 260}>
        <LineChart data={shown} margin={{ top: 16, right: 16, bottom: 8, left: 0 }}>
          <CartesianGrid {...gridProps} />
          {xAxis(plannedTargets)}
          <YAxis domain={axis.domain} ticks={axis.ticks} {...axisProps} width={48} />
          <Tooltip {...tooltipProps} labelFormatter={tooltipLabel} formatter={shownFormatter(axis)} />
          <Legend {...legendProps} />
          <ReferenceLine
            y={P99_THRESHOLD_MS}
            stroke="var(--bad)"
            strokeDasharray="4 4"
            label={desktop ? undefined : { value: `порог ${P99_THRESHOLD_MS} мс`, ...thresholdLabel }}
          />
          <Line dataKey="p50Shown" name="p50, мс" stroke="var(--series-p50)" strokeWidth={1.5}
            dot={overflowDot('p50', axis, 'var(--series-p50)')} isAnimationActive={false} />
          <Line dataKey="p90Shown" name="p90, мс" stroke="var(--series-p90)" strokeWidth={1.5}
            dot={overflowDot('p90', axis, 'var(--series-p90)')} isAnimationActive={false} />
          <Line dataKey="p99Shown" name="p99, мс" stroke="var(--series-p99)" strokeWidth={2}
            dot={overflowDot('p99', axis, 'var(--series-p99)')} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
      {above && <p className="hint">{overflowNote(axis)}</p>}
    </div>
  )
}

// Пропускная против целевой нагрузки: пока линии совпадают, сервис справляется
export function ThroughputChart({ steps, plannedTargets, desktop = false }: Props) {
  const points = toChartPoints(steps)
  const axis = rpsAxis(plannedTargets.map((target) => ({ target, throughput: target, p99: null })))
  const planned = plannedTargets.map((target) => ({ target }))

  return (
    <ResponsiveContainer width="100%" height={desktop ? 220 : 260}>
      <LineChart margin={{ top: 16, right: 16, bottom: 8, left: 0 }}>
        <CartesianGrid {...gridProps} />
        {xAxis(plannedTargets)}
        <YAxis domain={axis.domain} ticks={axis.ticks} {...axisProps} width={48} />
        <Tooltip {...tooltipProps} labelFormatter={tooltipLabel} />
        <Legend {...legendProps} />
        <Line
          data={planned}
          dataKey="target"
          name="целевая нагрузка"
          stroke="var(--series-target)"
          strokeDasharray="3 3"
          dot={false}
          isAnimationActive={false}
        />
        <Line
          data={points}
          dataKey="throughput"
          name="пропускная, запр/с"
          stroke="var(--series-throughput)"
          strokeWidth={2}
          isAnimationActive={false}
        />
      </LineChart>
    </ResponsiveContainer>
  )
}
