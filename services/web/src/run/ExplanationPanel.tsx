import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link, useNavigate } from 'react-router'
import { explainRun, startExperiment } from '../api/client'
import type { EmulatorExperimentPlan, RunExplanation } from '../api/types'
import { ExperimentSettings } from './ExperimentResult'
import { formatNumber } from './view'

type State =
  | { kind: 'idle' | 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; explanation: RunExplanation }

const metricLabels: Record<RunExplanation['facts'][number]['metric'], { label: string; unit: string }> = {
  request_count: { label: 'Завершённых попыток', unit: '' },
  skipped_count: { label: 'Пропусков агента', unit: '' },
  throughput_rps: { label: 'Пропускная способность', unit: ' запр/с' },
  p99_ms: { label: 'Задержка p99', unit: ' мс' },
  error_rate_percent: { label: 'Доля ошибок', unit: ' %' },
}

const explanationId = 'report-explanation'

export function ExplanationPanel({ runId, actionHost }: { runId: string; actionHost?: HTMLElement | null }) {
  const navigate = useNavigate()
  const [state, setState] = useState<State>({ kind: 'idle' })
  const [starting, setStarting] = useState(false)
  const [experimentError, setExperimentError] = useState('')
  const pending = useRef<AbortController | null>(null)
  const section = useRef<HTMLElement>(null)
  const reveal = useRef(false)
  const plan = state.kind === 'ready' ? state.explanation.experiment_plan : undefined
  useEffect(() => () => pending.current?.abort(), [])
  useEffect(() => {
    if (state.kind === 'idle' || !reveal.current)
      return
    reveal.current = false
    section.current?.scrollIntoView?.({ block: 'start' })
    section.current?.focus({ preventScroll: true })
  }, [state.kind])

  async function generate() {
    if (pending.current)
      return

    const controller = new AbortController()
    pending.current = controller
    setState({ kind: 'loading' })
    try {
      const explanation = await explainRun(runId, controller.signal)
      if (!controller.signal.aborted)
        setState({ kind: 'ready', explanation })
    } catch (error) {
      if (!controller.signal.aborted)
        setState({
          kind: 'error',
          message: error instanceof Error ? error.message : 'Не удалось получить GPT-объяснение.',
        })
    } finally {
      pending.current = null
    }
  }

  async function checkHypothesis(plan: EmulatorExperimentPlan) {
    if (starting)
      return
    setStarting(true)
    setExperimentError('')
    try {
      const { id } = await startExperiment(runId, plan.parameter)
      void navigate(`/runs/${encodeURIComponent(id)}`)
    } catch (error) {
      setExperimentError(error instanceof Error ? error.message : 'Не удалось запустить эксперимент.')
    } finally {
      setStarting(false)
    }
  }

  const action = actionHost && createPortal(
    state.kind === 'idle'
      ? <button className="report-explain-button" type="button" onClick={() => {
          reveal.current = true
          void generate()
        }}>Объяснить через GPT</button>
      : <a className="button report-explain-button" href={`#${explanationId}`}>К GPT-объяснению</a>,
    actionHost,
  )
  if (state.kind === 'idle' && actionHost !== undefined)
    return action

  const panel = (
    <section className="panel explanation" id={explanationId} ref={section} tabIndex={-1} aria-label="GPT-объяснение">
      <h2>GPT-объяснение</h2>
      {state.kind === 'ready' ? (
        <div className="explanation-details" aria-live="polite">
          <h3>Гипотеза</h3>
          <p>{state.explanation.hypothesis}</p>
          <h3>Факты</h3>
          <ul className="reasons">
            {state.explanation.facts.map((fact) => {
              const { label, unit } = metricLabels[fact.metric]
              return (
                <li key={`${fact.step_index}-${fact.metric}`}>
                  Ступень {fact.step_index} при {formatNumber(fact.target_rps, 3)} запр/с.
                  {' '}{label} <strong>{formatNumber(fact.value, 3)}{unit}</strong>
                </li>
              )
            })}
          </ul>
          <h3>Проверочный эксперимент</h3>
          <p>{state.explanation.experiment}</p>
          {plan && (
            <>
              <ExperimentSettings plan={plan} />
              <p className="hint">Повторим исходный сценарий. Новое значение останется в настройках Лаборатории.</p>
              <button type="button" disabled={starting} onClick={() => void checkHypothesis(plan)}>
                {starting ? 'Запускаем…' : 'Проверить гипотезу'}
              </button>
              {experimentError && <p className="alert" role="alert">{experimentError}</p>}
            </>
          )}
          {!!state.explanation.sources?.length && (
            <>
              <h3 id="similar-reports-heading">Похожие разборы</h3>
              <ul className="reasons" aria-labelledby="similar-reports-heading">
                {state.explanation.sources.map((source) => (
                  <li key={source.run_id}>
                    <Link to={`/runs/${encodeURIComponent(source.run_id)}`}>
                      {source.scenario_name || `Прогон ${source.run_id.slice(0, 8)}`}
                    </Link>
                    {source.finished_at && (
                      <> · <time dateTime={source.finished_at}>{new Date(source.finished_at).toLocaleString('ru-RU')}</time></>
                    )}
                    <p>{source.summary}</p>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      ) : (
        <>
          {state.kind === 'idle' &&
            <p className="placeholder">Передаёт OpenAI замеры, вывод анализатора и найденные похожие разборы.</p>}
          {state.kind === 'error' && <p className="alert" role="alert">{state.message}</p>}
          <button type="button" onClick={generate} disabled={state.kind === 'loading'}>
            {state.kind === 'loading' ? 'Готовим объяснение…'
              : state.kind === 'error' ? 'Повторить запрос к GPT' : 'Объяснить через GPT'}
          </button>
        </>
      )}
    </section>
  )

  return <>{action}{panel}</>
}
