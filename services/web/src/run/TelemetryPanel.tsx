import { CartesianGrid, Legend, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { Run } from '../api/types'
import { axisProps, gridProps, legendProps, tooltipProps } from '../components/chartStyle'
import { formatNumber } from './view'

interface Point {
  seconds: number
  p99?: number | null
  workers?: number | null
  workersTotal?: number | null
  queue?: number | null
  queueCapacity?: number | null
  rejected?: number | null
  cpu?: number | null
  memory?: number | null
  requests?: number | null
}

interface Window {
  index: number
  start: number
  end: number
}

type Metric = Exclude<keyof Point, 'seconds'>

interface Plot {
  title: string
  unit?: string
  series: { key: Metric; name: string; color: string; dashed?: boolean }[]
}

const plots: Plot[] = [
  { title: 'Задержка p99', unit: 'мс', series: [{ key: 'p99', name: 'p99', color: 'var(--series-p99)' }] },
  { title: 'CPU процесса', unit: '%', series: [{ key: 'cpu', name: 'CPU', color: 'var(--series-throughput)' }] },
  { title: 'Память процесса', unit: 'МиБ', series: [{ key: 'memory', name: 'Рабочий набор', color: 'var(--series-p90)' }] },
  { title: 'Активные HTTP-запросы', series: [{ key: 'requests', name: 'Запросы', color: 'var(--series-p50)' }] },
  { title: 'Пул обработчиков', series: [
    { key: 'workers', name: 'Занято', color: 'var(--series-throughput)' },
    { key: 'workersTotal', name: 'Всего', color: 'var(--series-target)', dashed: true },
  ] },
  { title: 'Очередь', series: [
    { key: 'queue', name: 'В очереди', color: 'var(--series-p90)' },
    { key: 'queueCapacity', name: 'Ёмкость', color: 'var(--series-target)', dashed: true },
  ] },
  { title: 'Прирост отказов', series: [{ key: 'rejected', name: 'Отказы', color: 'var(--bad)' }] },
]

export function TelemetryPanel({ run }: { run: Run }) {
  const telemetry = run.telemetry
  if (!telemetry || telemetry.status === 'disabled')
    return null

  const start = run.started_at ? Date.parse(run.started_at) : NaN
  const samples = telemetryPoints(telemetry.snapshots, start)
  let plannedStart = 0
  let missingWindows = false
  const windows: Window[] = []
  const latencies: Point[] = []
  for (const step of run.steps) {
    const actualStart = step.load_started_unix_us == null ? NaN : (step.load_started_unix_us / 1000 - start) / 1000
    const actualEnd = step.load_ended_unix_us == null ? NaN : (step.load_ended_unix_us / 1000 - start) / 1000
    const measured = Number.isFinite(actualStart) && actualEnd > Math.max(0, actualStart)
    missingWindows ||= !measured
    const window = {
      index: step.index,
      start: measured ? Math.max(0, actualStart) : plannedStart,
      end: measured ? actualEnd : plannedStart + step.duration_seconds,
    }
    windows.push(window)
    if (step.request_count > 0) {
      latencies.push({ seconds: window.end, p99: step.latency_ms.p99 })
    }
    plannedStart = window.end
  }
  const end = Math.max(1, plannedStart, samples.at(-1)?.seconds ?? 0)
  const seriesPlots = plots.slice(1).filter((plot) =>
    plot.series.some(({ key }) => samples.some((point) => point[key] != null)))
  const visible = seriesPlots.length > 0 && latencies.length > 0 ? [plots[0], ...seriesPlots] : seriesPlots

  return (
    <section className="panel telemetry-panel" aria-labelledby="telemetry-heading">
      <div className="panel-head">
        <h2 id="telemetry-heading">Телеметрия цели</h2>
        {visible.length > 0 && (
          <span className="hint telemetry-context">Время от начала прогона{windows.length > 0 && ' · пунктир отмечает начало ступени'}</span>
        )}
      </div>
      {visible.length === 0 && <p className="muted" role="status">Замеры от цели недоступны.</p>}
      {telemetry.status === 'partial' && (
        <p className="note warn">Телеметрия неполная{telemetry.failed_polls > 0 && ` · пропущено опросов: ${telemetry.failed_polls}`}.</p>
      )}
      {visible.length > 0 && missingWindows && (
        <p className="hint telemetry-boundaries">Для ступеней без временных меток показаны расчётные границы.</p>
      )}
      {visible.length > 0 && (
        <div className="grid even">
          {visible.map((plot) => (
            <TelemetryChart
              key={plot.title}
              plot={plot}
              points={plot.series[0].key === 'p99' ? latencies : samples}
              windows={windows}
              end={end}
            />
          ))}
        </div>
      )}
    </section>
  )
}

function telemetryPoints(samples: NonNullable<Run['telemetry']>['snapshots'], start: number): Point[] {
  const points = new Map<number, Point>()
  let rejectedBefore: number | null = null
  let processStarted: string | null = null
  let refusals = 0
  for (const { snapshot } of samples) {
    const seconds = (Date.parse(snapshot.captured_at) - start) / 1000
    if (!Number.isFinite(seconds) || seconds < 0 || points.has(seconds))
      continue
    const { process, rejected_total: rejected } = snapshot
    if (snapshot.started_at !== processStarted) {
      processStarted = snapshot.started_at
      rejectedBefore = null
    }
    if (rejected != null) {
      if (rejectedBefore != null && rejected >= rejectedBefore)
        refusals += rejected - rejectedBefore
      rejectedBefore = rejected
    }
    points.set(seconds, {
      seconds,
      workers: snapshot.workers_busy,
      workersTotal: snapshot.workers_total,
      queue: snapshot.queue_length,
      queueCapacity: snapshot.queue_capacity,
      rejected: rejected == null ? null : refusals,
      cpu: process?.cpu_percent,
      memory: process?.memory_bytes == null ? null : process.memory_bytes / (1024 * 1024),
      requests: process?.active_http_requests,
    })
  }
  return [...points.values()].sort((a, b) => a.seconds - b.seconds)
}

function TelemetryChart({ plot, points, windows, end }: {
  plot: Plot
  points: Point[]
  windows: Window[]
  end: number
}) {
  const label = (value: unknown) => {
    const seconds = Number(value)
    const step = windows.find(({ start, end }) => start <= seconds && seconds <= end)
    return `${formatNumber(seconds, 1)} с${step ? ` · ступень ${step.index}` : ''}`
  }
  return (
    <div className="performance-plot telemetry-plot">
      <h3>{plot.title}{plot.unit && `, ${plot.unit}`}</h3>
      <ResponsiveContainer width="100%" height={200}>
        <LineChart data={points} margin={{ top: 12, right: 12, bottom: 4, left: 0 }}>
          <CartesianGrid {...gridProps} />
          <XAxis type="number" dataKey="seconds" domain={[0, end]} {...axisProps}
            tickFormatter={(value: number) => `${formatNumber(value, 1)} с`} />
          <YAxis domain={[0, 'auto']} width={52} {...axisProps} tickFormatter={(value: number) => formatNumber(value, 1)} />
          <Tooltip {...tooltipProps} labelFormatter={label}
            formatter={(value) => `${formatNumber(Number(value), 1)}${plot.unit ? ` ${plot.unit}` : ''}`} />
          {plot.series.length > 1 && <Legend {...legendProps} />}
          {windows.map(({ index, start }) => (
            <ReferenceLine key={index} x={start} stroke="var(--line-3)" strokeDasharray="3 3" />
          ))}
          {plot.series.map(({ key, name, color, dashed }) => (
            <Line key={key} dataKey={key} name={name} stroke={color} strokeWidth={2}
              strokeDasharray={dashed ? '5 3' : undefined}
              dot={points.filter((point) => point[key] != null).length <= 8 ? { r: 2 } : false} isAnimationActive={false} />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  )
}
