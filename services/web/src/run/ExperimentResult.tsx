import { Link } from 'react-router'
import type { EmulatorExperimentPlan, Run } from '../api/types'
import { formatNumber } from './view'

export function ExperimentSettings({ plan }: { plan: EmulatorExperimentPlan }) {
  const parameter = plan.parameter === 'workers' ? 'Обработчики' : 'Размер очереди'
  const successful = plan.metric === 'successful_rps_in_step'
  return (
    <dl className="facts">
      <dt>{parameter}</dt><dd>{plan.before} → {plan.after}</dd>
      <dt>Проверяем при</dt><dd>{formatNumber(plan.target_rps, 3)} запр/с</dd>
      <dt>Критерий</dt>
      <dd>{successful ? 'Не меньше' : 'Не больше'} {metricValue(plan, plan.threshold)}</dd>
    </dl>
  )
}

export function ExperimentResult({ run }: { run: Run }) {
  if (!run.experiment)
    return null

  const { baseline_id: baselineId, plan } = run.experiment
  const step = run.steps.find((step) => step.index === plan.step_index)
  const value = run.status === 'completed' && step && step.request_count > 0 && step.skipped_count === 0
    ? plan.metric === 'successful_rps_in_step' ? step.successful_rps_in_step : step.errors.rate_percent
    : undefined
  const reached = value !== undefined && (plan.metric === 'successful_rps_in_step'
    ? value >= plan.threshold
    : value <= plan.threshold)
  const compare = new URLSearchParams({ before: baselineId, after: run.id })

  return (
    <section className="panel" aria-labelledby="experiment-result">
      <h2 id="experiment-result">Проверка гипотезы</h2>
      <ExperimentSettings plan={plan} />
      {value === undefined
        ? <p className="hint">Для оценки эксперимента нужны замеры этой ступени без пропусков агента.</p>
        : <p>
            <strong>{reached ? 'Критерий выполнен' : 'Критерий не выполнен'}</strong>
            {' · '}{metricValue(plan, plan.baseline_value)} → {metricValue(plan, value)}
          </p>}
      <div className="actions">
        <Link to={`/runs/${encodeURIComponent(baselineId)}`}>Исходный прогон</Link>
        {run.status === 'completed' && <Link className="button" to={`/compare?${compare}`}>Сравнить до и после</Link>}
      </div>
    </section>
  )
}

function metricValue(plan: EmulatorExperimentPlan, value: number) {
  const unit = plan.metric === 'successful_rps_in_step' ? 'успешных запр/с' : '% ошибок'
  return `${formatNumber(value, 2)} ${unit}`
}
