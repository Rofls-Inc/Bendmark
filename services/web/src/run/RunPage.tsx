import { Fragment, useEffect, useState, type ReactNode } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { resultUrl } from '../api/client'
import { FINAL_STATUSES, type Diagnosis, type Run, type Target } from '../api/types'
import { LatencyChart, ThroughputChart } from '../components/LiveCharts'
import { PerformanceChart } from '../components/PerformanceChart'
import { State } from '../components/State'
import { StatusBadge } from '../components/StatusBadge'
import { StepsTable } from '../components/StepsTable'
import { PhotoFinish } from './PhotoFinish'
import { StopButton } from '../components/StopButton'
import { ExplanationPanel } from './ExplanationPanel'
import { ExperimentResult } from './ExperimentResult'
import { MlDiagnosisPanel } from './MlDiagnosisPanel'
import { TelemetryPanel } from './TelemetryPanel'
import { useRun } from './useRun'
import {
  P99_THRESHOLD_MS,
  currentStep,
  firstSkippedStep,
  hasExcessiveSkips,
  formatClock,
  formatDuration,
  formatNumber,
  headline,
  progress,
} from './view'

export function RunPage({ desktop = false }: { desktop?: boolean }) {
  const { id = '' } = useParams()
  const { state, applyRun } = useRun(id)

  if (state.kind === 'loading')
    return <div className="page"><State kind="loading" title="Загружаем прогон…" /></div>
  if (state.kind === 'error')
    return (
      <div className="page">
        <State kind="error" title={state.message}>
          <Link to="/">К новому прогону</Link>
        </State>
      </div>
    )

  const { run, offline } = state
  return FINAL_STATUSES.includes(run.status)
    ? <Report key={run.id} run={run} offline={offline} desktop={desktop} />
    : <Live run={run} offline={offline} onStopped={applyRun} desktop={desktop} />
}

// Заголовки и тело запроса сценария; у GET без заголовков блока нет
function RequestDetails({ target }: { target: Target }) {
  const headers = Object.entries(target.headers ?? {})
  const body = target.body ?? ''
  if (headers.length === 0 && body === '')
    return null

  const parts = [
    headers.length > 0 && `заголовков: ${headers.length}`,
    body !== '' && `тело: ${formatNumber(new TextEncoder().encode(body).length)} Б`,
  ].filter(Boolean)
  const text = [headers.map(([name, value]) => `${name}: ${value}`).join('\n'), body].filter(Boolean).join('\n\n')
  return (
    <details className="request">
      <summary>Запрос · {parts.join(' · ')}</summary>
      <pre>{text}</pre>
    </details>
  )
}

function Header({ run, subtitle, actions, toolbarTitle }: {
  run: Run; subtitle: string; actions?: ReactNode; toolbarTitle?: string
}) {
  const planned = run.scenario.steps.reduce((sum, s) => sum + s.duration_seconds, 0)
  return (
    <header className="page-header">
      <div>
        <p className="eyebrow">{subtitle}</p>
        <h1>{run.scenario.name}</h1>
        <div className="meta">
          <StatusBadge status={run.status} />
          <span>{run.scenario.target.method} <code>{run.scenario.target.url}</code></span>
          <span>{run.scenario.steps.length} ступеней · {formatDuration(planned)}</span>
          {run.agent_count != null && <Link to="/agents">Агенты: {run.agent_count}</Link>}
        </div>
        <RequestDetails target={run.scenario.target} />
      </div>
      {actions && (
        <div className={toolbarTitle ? 'desktop-toolbar live-toolbar' : 'actions'}>
          {toolbarTitle && <span className="desktop-title">{toolbarTitle}</span>}
          {actions}
        </div>
      )}
    </header>
  )
}

interface PageProps {
  run: Run
  // Последний опрос не удался: показываем прошлый ответ и предупреждение
  offline: boolean
}

function Offline() {
  return <p className="alert">Нет связи с координатором, повторяем…</p>
}

// Текущее время, обновляется раз в секунду, пока active
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active)
      return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

function Live({ run, offline, onStopped, desktop }: PageProps & {
  onStopped: (run: Run) => void; desktop: boolean
}) {
  const steps = run.steps
  const now = useNow(run.status === 'running')
  const time = progress(run, now)
  // Следующая незавершённая ступень, включая ожидание запоздалых ответов.
  const current = currentStep(run)
  const total = run.scenario.steps.length
  const last = steps.at(-1)
  const planned = run.scenario.steps.map((s) => s.target_rps)
  const skipped = firstSkippedStep(steps)
  const liveStep = `${current ?? '—'} из ${total}`
  const targetRps = current ? formatNumber(run.scenario.steps[current - 1].target_rps) : null
  const clock = `${formatClock(time.elapsedSeconds)} / ${formatClock(time.totalSeconds)}`
  const throughput = last ? formatNumber(last.throughput_rps) : '—'
  const p99 = last ? formatNumber(last.latency_ms.p99) : '—'
  const errors = last ? formatNumber(last.errors.rate_percent, 1) : '—'
  const progressBar = (
    <div
      className={`progress${run.status === 'created' ? ' idle' : ''}`}
      role="progressbar"
      aria-label="Ход прогона"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(time.fraction * 100)}
    >
      <div style={{ width: `${time.fraction * 100}%` }} />
    </div>
  )

  return (
    <div className={desktop ? 'page desktop-page desktop-live' : 'page'}>
      <Header
        run={run}
        subtitle="прогон"
        toolbarTitle={desktop ? 'Живой прогон' : undefined}
        actions={<StopButton runId={run.id} onStopped={onStopped} />}
      />
      {offline && <Offline />}

      {run.status === 'created' && (
        <State kind="loading" title="Подготовка">
          <p className="muted">Прогон в очереди и ждёт агента. Координатор запускает прогоны по одному.</p>
        </State>
      )}

      {desktop ? (
        <>
          <section className="panel live-progress" aria-labelledby="live-progress-title">
            <div className="panel-head live-panel-head">
              <h2 id="live-progress-title">Ход прогона</h2>
              <span className="hint">Ступеней завершено: {steps.length} из {total}</span>
            </div>
            <dl className="live-metrics">
              <LiveMetric label="Текущая ступень" value={liveStep} />
              <LiveMetric label="Целевая нагрузка" value={targetRps ?? '—'} unit={targetRps ? 'запросов/с' : undefined} />
              <LiveMetric label="Время прогона" value={clock} />
            </dl>
            {progressBar}
          </section>
          <section className="panel" aria-labelledby="live-last-title">
            <div className="panel-head live-panel-head">
              <h2 id="live-last-title">Последняя завершённая ступень</h2>
              {last && <span className="hint">{formatNumber(last.target_rps, 3)} запросов/с</span>}
            </div>
            {last ? (
              <dl className="live-metrics">
                <LiveMetric label="Задержка p99" value={p99} unit="мс" />
                <LiveMetric label="Доля ошибок" value={errors} unit="%" />
                <LiveMetric label="Пропускная способность" value={throughput} unit="запросов/с" />
              </dl>
            ) : <p className="hint live-awaiting">Замеры появятся после завершения первой ступени.</p>}
          </section>
        </>
      ) : (
        <>
          <section className="stats">
            <Stat label="Ступень" value={liveStep} hint={targetRps ? `${targetRps} запр/с` : undefined} />
            <Stat label="Время" value={clock} />
            <Stat label="Пропускная" value={throughput} unit="запр/с" hint="последняя ступень" />
            <Stat label="p99" value={p99} unit="мс" hint="последняя ступень" />
            <Stat label="Ошибки" value={errors} unit="%" hint="последняя ступень" />
          </section>
          {progressBar}
        </>
      )}

      {skipped !== null && <SkippedNote step={skipped} />}

      {steps.length > 0 && (
        <div className="grid even">
          <section className="panel">
            <div className="panel-head live-panel-head">
              <h2>Задержка</h2>
              <span className="hint">{desktop ? 'мс' : 'мс по ступеням'}</span>
            </div>
            <LatencyChart steps={steps} plannedTargets={planned} desktop={desktop} />
            {desktop && (
              <div className="hint live-chart-footer">
                <span>Пунктир — порог {P99_THRESHOLD_MS} мс</span>
                <span>Нагрузка, запросов/с</span>
              </div>
            )}
          </section>
          <section className="panel">
            <div className="panel-head live-panel-head">
              <h2>{desktop ? 'Пропускная способность' : 'Пропускная'}</h2>
              <span className="hint">{desktop ? 'запросов/с' : 'запр/с против целевой'}</span>
            </div>
            <ThroughputChart steps={steps} plannedTargets={planned} desktop={desktop} />
            {desktop && <div className="hint live-chart-footer"><span>Нагрузка, запросов/с</span></div>}
          </section>
        </div>
      )}

      <section className="panel">
        <div className="panel-head live-panel-head">
          <h2>Ступени</h2>
          <span className="hint">{steps.length} из {total}</span>
        </div>
        {steps.length === 0 && !current ? (
          <State kind="empty" title="Ступеней пока нет">
            <p className="muted">Результаты придут после первой ступени.</p>
          </State>
        ) : (
          <StepsTable
            steps={steps}
            fullStepLabel={desktop}
            runningStep={current && current > steps.length
              ? { index: current, targetRps: run.scenario.steps[current - 1].target_rps }
              : null}
          />
        )}
      </section>
    </div>
  )
}

function LiveMetric({ label, value, unit }: { label: string; value: string; unit?: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}{unit && <> <span>{unit}</span></>}</dd>
    </div>
  )
}

function Report({ run, offline, desktop }: PageProps & { desktop: boolean }) {
  const navigate = useNavigate()
  const [explanationAction, setExplanationAction] = useState<HTMLDivElement | null>(null)
  const [selectedRps, setSelectedRps] = useState<number | null>(null)
  const { steps, analysis } = run
  const selectedStepIndex = desktop ? steps.find((step) => step.target_rps === selectedRps)?.index : undefined
  const failed = analysis?.status === 'found' && analysis.failed_step_index != null
    ? steps.find((s) => s.index === analysis.failed_step_index)
    : undefined
  const skipped = analysis && analysis.analyzed_steps < steps.length && steps[analysis.analyzed_steps]?.skipped_count > 0
    ? steps[analysis.analyzed_steps].index : firstSkippedStep(steps)
  const observed = steps.filter(s => !hasExcessiveSkips(s) && s.request_count > 0 && s.latency_ms.p99 <= 500 &&
    s.errors.count / s.request_count <= .01 && s.successful_rps_in_step != null && s.successful_rps_in_step >= s.target_rps * .98).at(-1)
  const anomaly = steps.find(s => hasExcessiveSkips(s)) ?? steps.find(s => s.latency_ms.p99 > P99_THRESHOLD_MS)
  // Recheck opens the form, never silently repeats requests. Particularly important for non-idempotent methods.
  const downloadable = run.status === 'completed' || run.status === 'aborted'
  const canExplain = steps.length > 0 && downloadable && (analysis?.status === 'found' ||
    analysis?.status === 'not_found' || analysis?.status === 'undetermined')
  const download = downloadable && (
    <a className="button" href={resultUrl(run.id)} download={`${run.scenario.name}-${run.id.slice(0, 8)}.json`}>
      Скачать result.json
    </a>
  )

  const actions = (
    <>
      <button type="button" onClick={() => navigate('/', { state: { scenario: run.scenario } })}>Повторить</button>
      {run.status === 'completed' && (
        <Link className="button" to={`/compare?before=${encodeURIComponent(run.id)}`}>Сравнить</Link>
      )}
      {!desktop && download}
    </>
  )

  return (
    <div className={desktop ? 'page desktop-page desktop-report' : 'page'}>
      {desktop && (
        <div className="desktop-toolbar report-toolbar">
          <span className="desktop-title">Отчёт о прогоне</span>
          <div className="actions">
            {actions}
            {downloadable && (
              <details className="report-actions" onKeyDown={(event) => {
                if (event.key === 'Escape' && event.currentTarget.open) {
                  event.currentTarget.open = false
                  event.currentTarget.querySelector('summary')?.focus()
                }
              }}>
                <summary aria-label="Ещё действия" title="Ещё действия">⋯</summary>
                <div className="report-actions-popover">
                  {download}
                </div>
              </details>
            )}
          </div>
        </div>
      )}
      <Header run={run} subtitle="отчёт" actions={desktop ? undefined : actions} />
      {offline && <Offline />}

      {run.status === 'failed' && (
        <p className="alert">
          {run.error || 'Прогон завершился сбоем.'}
          {steps.length > 0 && ` Полученные ступени (${steps.length} из ${run.scenario.steps.length}) сохранены для диагностики.`}
        </p>
      )}
      {run.status === 'aborted' && (
        <p className="note">
          {run.error ? `${run.error}. ` : 'Прогон остановлен. '}
          Данные есть только по полностью пройденным ступеням: {steps.length} из {run.scenario.steps.length}.
        </p>
      )}

      <LimitCard run={run} failed={failed} desktop={desktop}
        explanationRef={desktop && canExplain ? setExplanationAction : undefined} />
      <ExperimentResult run={run} />
      {run.can_investigate && <section className="panel">
        <div className="panel-head">
          <h2>AI-инженер</h2>
          <Link to={`/runs/${run.id}/investigation`}>Открыть расследование →</Link>
        </div>
        <p className="hint">Проверьте, повторяется ли результат и как он зависит от нагрузки и маршрута до ABStock.</p>
      </section>}

      {skipped !== null && <SkippedNote step={skipped} />}
      {observed && skipped !== null && observed.index > skipped && <p className="note">
        Отдельная успешная ступень: {formatNumber(observed.successful_rps_in_step!, 1)} запр/с в окне при p99 {formatNumber(observed.latency_ms.p99, 1)} мс.
        Это наблюдение выше границы анализа, а не подтверждённый предел. Повторите аномальные ступени в контролируемой среде.
      </p>}
      {skipped === null && steps.some(s => s.skipped_count > 0) && <p className="note">Пропуски в пределах допуска 0,1%. Счётчики сохранены; оценка относится к фактически поданной нагрузке.</p>}
      {anomaly && downloadable && run.scenario.target.method === 'GET' && <section className="panel">
        <div className="panel-head"><h2>Проверка аномалии</h2><button type="button" onClick={() => navigate('/', { state: { scenario: {
          ...run.scenario, name: `${run.scenario.name} · повтор ступени ${anomaly.index}`, steps: [{ target_rps: anomaly.target_rps, duration_seconds: anomaly.duration_seconds }],
        } } })}>Подготовить повтор ступени {anomaly.index}</button></div>
        <p className="hint">{hasExcessiveSkips(anomaly) ? 'Генератор не подал запланированную нагрузку; причина может быть в занятых слотах, задержке ответов или ресурсах.' : 'Задержка превысила порог. Повтор позволит проверить устойчивость наблюдения.'} Перед запуском установите то же число агентов: {run.agent_count ?? 'как в исходном прогоне'}.</p>
      </section>}

      {steps.length === 0 ? (
        <State kind="empty" title="Ни одна ступень не завершилась">
          <p className="muted">Кривой и таблицы нет: агент не прислал ни одной полной ступени.</p>
        </State>
      ) : (
        <div className="grid report">
          <div className="column">
            <section className={desktop ? 'report-charts' : 'panel'}>
              <h2>{desktop ? 'Замеры под нагрузкой' : 'Кривая производительности'}</h2>
              <PerformanceChart
                steps={steps}
                limitRps={analysis?.status === 'found' ? analysis.limit_rps : null}
                desktop={desktop}
                failedRps={failed?.target_rps}
                limitConfirmed={analysis?.limit_confirmed}
                selectedRps={selectedRps}
                onSelectRps={setSelectedRps}
              />
            </section>
            <section className="panel">
              <div className="panel-head">
                <h2>Ступени</h2>
                <span className="hint">{steps.length} из {run.scenario.steps.length}</span>
              </div>
              <StepsTable steps={steps} analysis={analysis} fullStepLabel={desktop}
                selectedStepIndex={selectedStepIndex} />
            </section>
            <PhotoFinish key={run.id} runId={run.id} steps={steps} />
          </div>
          <div className="column">
            {desktop
              ? <ReportDetails key={run.id} run={run} failed={failed} />
              : <>
                  <RunFacts run={run} />
                  <section className="panel">
                    <h2>Почему отказ</h2>
                    <Reasons analysis={analysis} />
                  </section>
                  <section className="panel">
                    <h2>Диагноз</h2>
                    <DiagnosisNote analysis={analysis} />
                  </section>
                  {run.ml_diagnosis && <MlDiagnosisPanel diagnosis={run.ml_diagnosis} />}
                </>}
            {canExplain && <ExplanationPanel key={run.id} runId={run.id}
              actionHost={desktop ? explanationAction : undefined} />}
          </div>
        </div>
      )}
      {(!desktop || steps.length === 0) && <TelemetryPanel run={run} />}
    </div>
  )
}

// Главный вывод отчёта: предел или почему его нет, и что было на ступени отказа
function LimitCard({ run, failed, desktop, explanationRef }: {
  run: Run; failed?: Run['steps'][number]; desktop: boolean
  explanationRef?: (element: HTMLDivElement | null) => void
}) {
  const head = headline(run)
  const confirmed = run.analysis?.limit_confirmed
  const emptyValue = head.kind === 'pending' ? 'Ищем предел…'
    : head.kind === 'below-first' ? 'Ниже первой ступени' : 'Не определён'
  const bound = head.kind === 'lower-bound' ? '≥ ' : head.kind === 'below-first' ? '< ' : ''

  if (desktop) {
    const title = head.kind === 'lower-bound' ? 'Нижняя оценка'
      : failed && confirmed === false ? 'Оценка предела' : 'Предел'
    const measured = failed && failed.request_count > 0
    const slow = measured && failed.latency_ms.p99 > P99_THRESHOLD_MS
    const layout = failed ? ' report-limit-with-failure' : explanationRef ? ' report-limit-with-action' : ''

    return (
      <section className={`panel report-limit${layout}`} aria-label="Предел">
        <div className="report-limit-heading">
          <h2>{title}</h2>
          <p className="report-limit-value">
            {head.value == null ? emptyValue : <>{bound}{formatNumber(head.value, 3)} <span>запросов/с</span></>}
          </p>
          {failed && confirmed === false && <span className="limit-warning">Не подтверждена</span>}
          {failed && confirmed === true && <span className="limit-confirmed">Отказ подтверждён</span>}
          {!failed && <p className="report-limit-note">{head.caption}</p>}
        </div>
        {failed ? (
          <div className="report-limit-details">
            <dl className="report-limit-facts">
              <div>
                <dt>Отказ · ступень {failed.index}</dt>
                <dd>{formatNumber(failed.target_rps, 3)} <span>запросов/с</span></dd>
              </div>
              <div>
                <dt>Задержка p99</dt>
                <dd className={slow ? 'above-threshold' : undefined}>
                  {measured ? <>{formatNumber(failed.latency_ms.p99)} <span>мс</span></> : '—'}
                </dd>
                {measured && <dd className="report-limit-note">Порог {P99_THRESHOLD_MS} мс</dd>}
              </div>
              <div>
                <dt>Доля ошибок</dt>
                <dd>{measured ? `${formatNumber(failed.errors.rate_percent, 1)} %` : '—'}</dd>
              </div>
            </dl>
            <div className="report-limit-actions">
              <a className="button limit-evidence" href="#report-diagnosis" onClick={(event) => {
                const details = document.getElementById('report-diagnosis')
                if (details instanceof HTMLDetailsElement) {
                  event.preventDefault()
                  details.open = true
                  details.querySelector('summary')?.focus({ preventScroll: true })
                  details.scrollIntoView({ block: 'start' })
                }
              }}>Диагноз и признаки <span aria-hidden="true">↓</span></a>
              {explanationRef && <div ref={explanationRef} />}
            </div>
          </div>
        ) : explanationRef && <div className="report-limit-actions" ref={explanationRef} />}
      </section>
    )
  }

  return (
    <section className="limit" aria-label="Предел">
      <div className="limit-value">
        <h2 className="label">Предел</h2>
        {head.value != null
          ? (
            <p className="big">
              {bound}
              {formatNumber(head.value)}
              <span className="unit">запр/с</span>
            </p>
          )
          : <p className="caption">{emptyValue}</p>}
        {failed && confirmed === false && <p className="limit-warning">Предел не подтверждён</p>}
      </div>
      {failed ? (
        <div className="limit-details">
          <header>
            <h3>Отказ на ступени {failed.index}</h3>
            <span className="limit-text num">при {formatNumber(failed.target_rps)} запр/с</span>
          </header>
          <dl className="limit-metrics">
            <div>
              <dt className="label">Задержка p99</dt>
              <dd className="num">{formatNumber(failed.latency_ms.p99)} мс</dd>
            </div>
            <div>
              <dt className="label">Доля ошибок</dt>
              <dd className="num">{formatNumber(failed.errors.rate_percent, 1)} %</dd>
            </div>
          </dl>
          {confirmed == null && <p className="limit-text">{head.caption}</p>}
        </div>
      ) : <p className="limit-text">{head.caption}</p>}
    </section>
  )
}

const diagnosisCauses: Record<NonNullable<Diagnosis['cause']>, string | null> = {
  rejecting: 'сервис отклоняет запросы',
  slow_responses: 'сервис не успевает отвечать',
  saturation: 'насыщение ресурсов сервиса',
  inconclusive: null,
}

function diagnosisSummary(diagnosis?: Diagnosis | null) {
  const cause = diagnosis?.status === 'diagnosed' && diagnosis.cause ? diagnosisCauses[diagnosis.cause] : null
  return cause ? `Вероятная причина — ${cause}` : 'Причина отказа не определена'
}

function ReportDetails({ run, failed }: { run: Run; failed?: Run['steps'][number] }) {
  const [telemetryOpen, setTelemetryOpen] = useState(false)
  const telemetry = run.telemetry
  const diagnosis = run.analysis?.diagnosis

  return (
    <section className="panel report-details" aria-labelledby="report-details-title">
      <h2 id="report-details-title">Подробности</h2>
      <details id="report-diagnosis">
        <summary>
          <span>Диагноз и признаки</span>
          {failed && <span className="hint">{diagnosisSummary(diagnosis)}</span>}
        </summary>
        <div className="report-detail-content report-diagnosis-grid">
          <div className="panel report-detail-group">
            <h3>Диагноз</h3>
            <DiagnosisNote analysis={run.analysis} />
          </div>
          <div className="panel report-detail-group">
            <h3>Признаки отказа</h3>
            {failed && failed.request_count > 0 && (
              <dl className="facts">
                <dt>Задержка p99 на ступени {failed.index}</dt>
                <dd>{formatNumber(failed.latency_ms.p99, 1)} мс</dd>
                <dt>Ошибки на этой ступени</dt>
                <dd>{formatNumber(failed.errors.rate_percent, 1)} %</dd>
              </dl>
            )}
            <Reasons analysis={run.analysis} />
          </div>
          {run.ml_diagnosis && <MlDiagnosisPanel diagnosis={run.ml_diagnosis} />}
        </div>
      </details>
      {telemetry && telemetry.status !== 'disabled' && (
        <details onToggle={(event) => setTelemetryOpen(event.currentTarget.open)}>
          <summary>
            <span>Телеметрия цели</span>
            <span className="hint">Снимков: {formatNumber(telemetry.snapshots.length)}</span>
          </summary>
          {telemetryOpen && <TelemetryPanel run={run} />}
        </details>
      )}
      <details>
        <summary>
          <span>Параметры прогона</span>
          <span className="hint">Ступени: {run.steps.length} из {run.scenario.steps.length}</span>
        </summary>
        <RunFacts run={run} grouped />
      </details>
    </section>
  )
}

function RunFacts({ run, grouped = false }: { run: Run; grouped?: boolean }) {
  const peak = Math.max(...run.scenario.steps.map((s) => s.target_rps))
  const requests = run.steps.reduce((sum, s) => sum + s.request_count, 0)
  const load = [
    ['Ступеней', `${run.steps.length} из ${run.scenario.steps.length}`],
    ['Пиковая нагрузка', `${formatNumber(peak)} запр/с`],
    [grouped ? 'Завершённые попытки' : 'Запросов отправлено', formatNumber(requests)],
  ] as const
  const times = [
    ['Начат', formatTime(run.started_at)],
    ['Завершён', formatTime(run.finished_at)],
  ] as const
  return (
    <section className="panel">
      <h2>Прогон</h2>
      {grouped
        ? <div className="report-fact-groups">
            <div className="report-detail-group">
              <h3>Нагрузка</h3>
              <RunFactsTable title="Нагрузка" items={load} />
            </div>
            <div className="report-detail-group">
              <h3>Время</h3>
              <RunFactsTable title="Время" items={times} />
            </div>
          </div>
        : <FactList items={[...load, ...times]} />}
    </section>
  )
}

type FactItems = readonly (readonly [string, string])[]

function RunFactsTable({ title, items }: { title: string; items: FactItems }) {
  return (
    <table className="report-facts-table" aria-label={title}>
      <tbody>
        {items.map(([label, value]) => (
          <tr key={label}>
            <th scope="row">{label}</th>
            <td>{value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function FactList({ items }: { items: FactItems }) {
  return (
    <dl className="facts">
      {items.map(([label, value]) => (
        <Fragment key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </Fragment>
      ))}
    </dl>
  )
}

function formatTime(iso: string | null): string {
  if (!iso)
    return '—'
  return new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function Reasons({ analysis }: { analysis: Run['analysis'] }) {
  if (!analysis)
    return <p className="placeholder">Анализ не выполнялся.</p>
  if (analysis.reasons.length > 0)
    return (
      <ul className="reasons">
        {analysis.reasons.map((r) => <li key={r}>{r}</li>)}
      </ul>
    )
  return <p className="placeholder">{analysis.status === 'not_found' ? 'Ни одна ступень не отказала.' : analysis.message}</p>
}

// Пока только текст анализатора; причины и уверенность по макету — отдельной задачей
function DiagnosisNote({ analysis }: { analysis: Run['analysis'] }) {
  const diagnosis = analysis?.diagnosis
  if (!diagnosis)
    return <p className="placeholder">Анализатор не поставил диагноз для этого прогона.</p>
  return (
    <>
      <p>{diagnosis.explanation}</p>
      {diagnosis.evidence.length > 0 && (
        <ul className="reasons">
          {diagnosis.evidence.map((e) => <li key={e}>{e}</li>)}
        </ul>
      )}
    </>
  )
}

function SkippedNote({ step }: { step: number }) {
  return (
    <p className="note warn">
      С {step}-й ступени агент не успевал отправлять запросы. Предел ищется только по непрерывной серии пригодных замеров до этой ступени.
      Пропуски сверх допуска 0,1% означают ограничение генератора или ожидание ответов, а не доказанный отказ сервиса.
    </p>
  )
}

function Stat({ label, value, unit, hint }: { label: string; value: string; unit?: string; hint?: string }) {
  return (
    <div className="stat">
      <span className="label">{label}</span>
      <span className="value">
        {value}
        {unit && <span className="unit"> {unit}</span>}
      </span>
      {hint && <span className="hint">{hint}</span>}
    </div>
  )
}
