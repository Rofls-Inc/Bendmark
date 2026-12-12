import { useState } from 'react'
import { Link } from 'react-router'
import { CartesianGrid, Legend, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { Run, StepResult } from '../api/types'
import { Field } from '../components/Field'
import { State } from '../components/State'
import { axisProps, gridProps, legendProps, tooltipProps } from '../components/chartStyle'
import { formatNumber } from '../run/view'
import { pairSteps, sameRequest, stepKey, type StepPair } from './compareSteps'

interface Metric {
  key: string
  label: string
  unit: string
  digits: number
  direction: 'lower' | 'higher'
  read: (step: StepResult) => number | undefined
}

const metrics: Metric[] = [
  { key: 'p99', label: 'Задержка p99', unit: 'мс', digits: 1, direction: 'lower', read: (step) => step.latency_ms.p99 },
  { key: 'errors', label: 'Доля ошибок', unit: '%', digits: 2, direction: 'lower', read: (step) => step.errors.rate_percent },
  { key: 'successful', label: 'Успехи в окне', unit: 'запр/с', digits: 1, direction: 'higher', read: (step) => step.successful_rps_in_step },
  { key: 'throughput', label: 'Пропускная', unit: 'запр/с', digits: 1, direction: 'higher', read: (step) => step.throughput_rps },
]

const modes = { healthy: 'Норма', reject: 'Отказы', saturation: 'Насыщение', slow: 'Замедление' }

export function Comparison({ before, after, desktop = false }: { before: Run; after: Run; desktop?: boolean }) {
  const [chosenStep, setChosenStep] = useState('')
  const pairs = pairSteps(before.steps, after.steps)
  const comparable = pairs.filter((pair) => pair.valid)
  const experimentStep = after.experiment?.baseline_id === before.id ? after.experiment.plan.step_index : undefined
  const focus = comparable.find((pair) => stepKey(pair.before) === chosenStep)
    ?? comparable.find((pair) => pair.before.index === experimentStep)
    ?? comparable.at(-1)
  const unmatched = before.steps.length + after.steps.length - 2 * pairs.length
  const differentRequest = !sameRequest(before.scenario.target, after.scenario.target)
  const differentAgents = before.agent_count != null && after.agent_count != null && before.agent_count !== after.agent_count
  const runDetails = (
    <div className="grid even">
      <RunDetails label="До" run={before} showReportLink={!desktop} />
      <RunDetails label="После" run={after} showReportLink={!desktop} />
    </div>
  )
  const charts = focus && (
    <div className="grid even compare-plots">
      {metrics.filter((metric) => metric.key !== 'throughput').map((metric) => (
        pairs.some((pair) => pair.valid && (metric.read(pair.before) != null || metric.read(pair.after) != null)) &&
        <ComparisonChart key={metric.key} metric={metric} pairs={pairs} selected={focus.before.target_rps}
          desktop={desktop} />
      ))}
    </div>
  )

  return (
    <>
      {!desktop && runDetails}
      {differentRequest && <p className="note warn">Метод, URL, заголовки или тело запросов различаются. Это может объяснить разницу в результатах.</p>}
      {differentAgents && <p className="note warn">Прогоны выполнялись с разным числом агентов.</p>}
      {unmatched > 0 && <p className="note">В сравнение попали только ступени с одинаковой нагрузкой и длительностью.</p>}
      {pairs.some((pair) => !pair.valid) && (
        <p className="note warn">Ступени с пропусками агента или без завершённых запросов отмечены в таблице.</p>
      )}
      {!focus && <State kind="empty" title={pairs.length ? 'Недостаточно замеров для сравнения' : 'Нет общих ступеней'} />}
      {focus && (
        <section className="panel compare-results" aria-labelledby="compare-results-heading">
          <div className="panel-head compare-panel-head">
            <h2 id="compare-results-heading">Разница на одной ступени</h2>
            <Field label="Нагрузка">
              <select value={stepKey(focus.before)} onChange={(event) => setChosenStep(event.target.value)}>
                {comparable.map(({ before: step }) => (
                  <option key={stepKey(step)} value={stepKey(step)}>
                    {formatNumber(step.target_rps, 3)} запр/с · {formatNumber(step.duration_seconds, 2)} с
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div className="stats">
            {metrics.map((metric) => <MetricCard key={metric.key} metric={metric} pair={focus} />)}
          </div>
          {!desktop && charts}
        </section>
      )}
      {desktop && charts}
      {pairs.length > 0 && (
        <section className="panel" aria-labelledby="compare-steps-heading">
          {desktop ? (
            <div className="panel-head compare-panel-head">
              <h2 id="compare-steps-heading">Общие ступени</h2>
              <span className="hint">До → после</span>
            </div>
          ) : <h2 id="compare-steps-heading">Ступени · до → после</h2>}
          <div className="table-scroll">
            <table className="steps compare-steps">
              <thead>
                <tr>
                  <th scope="col">Нагрузка, <span className="compare-unit">запр/с</span></th>
                  <th scope="col">Длительность, с</th>
                  {metrics.map(({ key, label, unit }) => (
                    <th key={key} scope="col">{label}, <span className="compare-unit">{unit}</span></th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {pairs.map((pair) => (
                  <tr key={stepKey(pair.before)} className={pair === focus ? 'compare-selected' : undefined}
                    aria-current={desktop && pair === focus ? true : undefined}>
                    <td>{formatNumber(pair.before.target_rps, 3)}</td>
                    <td>{formatNumber(pair.before.duration_seconds, 2)}</td>
                    {pair.valid ? metrics.map((metric) => (
                      <td key={metric.key}>{metricValue(metric, pair.before)} → {metricValue(metric, pair.after)}</td>
                    )) : <td colSpan={metrics.length} className="warn">Недостаточно замеров</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {desktop && (
        <details className="panel compare-settings">
          <summary>Параметры обоих прогонов</summary>
          {runDetails}
        </details>
      )}
    </>
  )
}

function RunDetails({ label, run, showReportLink }: { label: string; run: Run; showReportLink: boolean }) {
  const { target } = run.scenario
  const emulator = run.emulator_configuration
  const settings = emulator?.settings
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>{label}</h2>
        {showReportLink && <Link to={`/runs/${encodeURIComponent(run.id)}`}>Открыть отчёт</Link>}
      </div>
      <p className="compare-run-name">{run.scenario.name || 'Прогон'}</p>
      <p className="meta"><span>{target.method} <code>{target.url}</code></span></p>
      <dl className="facts">
        {run.agent_count != null && <><dt>Агенты</dt><dd>{run.agent_count}</dd></>}
        <dt>Ступени</dt><dd>{run.steps.length}</dd>
        {settings && <>
          <dt>Режим</dt><dd>{modes[settings.mode] ?? settings.mode}</dd>
          <dt>Время обработки</dt><dd>{settings.service_time}</dd>
          {settings.mode !== 'healthy' && <><dt>Обработчики</dt><dd>{formatNumber(settings.workers)}</dd></>}
          {(settings.mode === 'saturation' || settings.mode === 'slow') && (
            <><dt>Размер очереди</dt><dd>{formatNumber(settings.queue_size)}</dd></>
          )}
          {settings.mode === 'slow' && <><dt>Дополнительная задержка</dt><dd>{settings.slow_delay}</dd></>}
        </>}
      </dl>
      {settings && <details className="request">
        <summary>Случайные задержки</summary>
        <dl className="facts">
          <dt>Разброс</dt><dd>{settings.jitter}</dd>
          <dt>Вероятность выброса</dt><dd>{formatNumber(Number(settings.outlier_rate) * 100, 2)} %</dd>
          <dt>Задержка выброса</dt><dd>{settings.outlier_delay}</dd>
          <dt>Seed</dt><dd>{settings.seed}</dd>
        </dl>
      </details>}
      {!settings && target.url.startsWith('http://emulator:8080/') && <p className="hint">Для этого прогона настройки эмулятора недоступны.</p>}
    </section>
  )
}

function MetricCard({ metric, pair }: { metric: Metric; pair: StepPair }) {
  const before = metric.read(pair.before)
  const after = metric.read(pair.after)
  const difference = before == null || after == null ? null : Number((after - before).toFixed(metric.digits))
  const deltaUnit = metric.key === 'errors' ? 'п. п.' : metric.unit
  const comparison = difference === null ? 'Изменение недоступно'
    : `${difference > 0 ? '+' : ''}${formatNumber(difference, metric.digits)} ${deltaUnit}`
  const improvement = difference !== null && difference !== 0 &&
    (metric.direction === 'higher' ? difference > 0 : difference < 0)
  const state = difference == null || difference === 0 || metric.key === 'throughput'
    ? 'neutral' : improvement ? 'better' : 'worse'

  return (
    <div className="stat compare-stat">
      <span className="label">{metric.label}</span>
      <strong className="compare-value">
        {metricValue(metric, pair.before)} → {metricValue(metric, pair.after)} <small>{metric.unit}</small>
      </strong>
      <span className="hint compare-delta" data-change={state}>{comparison}</span>
    </div>
  )
}

function metricValue(metric: Metric, step: StepResult): string {
  const value = metric.read(step)
  return value == null ? '—' : formatNumber(value, metric.digits)
}

function ComparisonChart({ metric, pairs, selected, desktop }: {
  metric: Metric; pairs: StepPair[]; selected: number; desktop: boolean
}) {
  const points = pairs.map(({ before, after, valid }) => ({
    load: before.target_rps,
    before: valid ? metric.read(before) ?? null : null,
    after: valid ? metric.read(after) ?? null : null,
  }))
  return (
    <section className={desktop ? `panel compare-plot compare-plot-${metric.key}` : 'compare-plot'}>
      {desktop ? (
        <div className="panel-head compare-panel-head">
          <h3>{metric.label}</h3>
          <span className="hint">{metric.unit}</span>
        </div>
      ) : <h3>{metric.label}, {metric.unit}</h3>}
      <ResponsiveContainer width="100%" height={215}>
        <LineChart data={points} syncId="run-comparison" margin={{ top: 10, right: 12, bottom: 4, left: 0 }}>
          <CartesianGrid {...gridProps} />
          <XAxis dataKey="load" tickFormatter={(value: number) => formatNumber(value, 3)}
            padding={desktop ? { left: 8, right: 8 } : undefined} {...axisProps} />
          <YAxis width={48} domain={[0, 'auto']} tickFormatter={(value: number) => formatNumber(value, 1)} {...axisProps} />
          <Tooltip {...tooltipProps} labelFormatter={(value) => `Нагрузка ${formatNumber(Number(value), 3)} запр/с`}
            formatter={(value) => `${formatNumber(Number(value), metric.digits)} ${metric.unit}`} />
          {!desktop && <Legend {...legendProps} />}
          <ReferenceLine x={selected} stroke={desktop ? 'var(--accent)' : 'var(--line-3)'} strokeDasharray="3 3" />
          <Line dataKey="before" name="До" stroke={desktop ? 'var(--compare-series)' : 'var(--series-p99)'} strokeWidth={2}
            strokeDasharray="5 3" dot={{ r: 2 }} isAnimationActive={false} />
          <Line dataKey="after" name="После" stroke={desktop ? 'var(--compare-series)' : 'var(--series-throughput)'} strokeWidth={2}
            dot={{ r: 2 }} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
      {desktop && (
        <div className="hint compare-plot-key">
          <span className="compare-key-before">До</span>
          <span className="compare-key-after">После</span>
          <span className="compare-key-load">Нагрузка, запр/с</span>
        </div>
      )}
    </section>
  )
}
