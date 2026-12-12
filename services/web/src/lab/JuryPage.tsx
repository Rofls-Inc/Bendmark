import { useEffect, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router'
import { createRun, stopRun, updateEmulatorConfiguration } from '../api/client'
import type { EmulatorMode, Run } from '../api/types'
import { refreshRecent } from '../run/recent'
import { useRun } from '../run/useRun'
import { formatNumber, needsPolling } from '../run/view'
import { modes } from './modes'
import './jury.css'

const rates = [6, 9, 15, 20]
const title = 'Секретный эксперимент'
const modeName = (value: EmulatorMode) => modes.find(mode => mode.value === value)?.name
const message = (error: unknown) => error instanceof Error ? error.message : 'Ошибка запроса'

export function JuryPage({ desktop = false }: { desktop?: boolean }) {
  const { id } = useParams()
  return <div className={desktop ? 'page desktop-page desktop-lab jury' : 'page jury'}>
    <header className={desktop ? 'desktop-toolbar' : 'page-header'}>
      <h1 className={desktop ? 'desktop-title' : undefined}>{title}</h1>
    </header>
    {id ? <Round key={id} id={id} /> : <Choice />}
  </div>
}

function Choice() {
  const navigate = useNavigate()
  const [choice, setChoice] = useState<EmulatorMode | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (choice) return
    const select = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return
      if (/^[1-4]$/.test(event.key)) setChoice(modes[Number(event.key) - 1].value)
    }
    window.addEventListener('keydown', select)
    return () => window.removeEventListener('keydown', select)
  }, [choice])

  async function start() {
    if (!choice || pending) return
    setPending(true)
    setError('')
    try {
      const config = await updateEmulatorConfiguration({
        mode: choice, workers: 2, service_time: '150ms', queue_size: 128, slow_delay: '700ms',
        jitter: '0s', outlier_rate: '0', outlier_delay: '0s', seed: '1',
      })
      const run = await createRun({
        name: title, target: { method: 'GET', url: config.target_url },
        steps: rates.map(target_rps => ({ target_rps, duration_seconds: 3 })),
      })
      refreshRecent()
      navigate('/lab/jury/' + run.id, { replace: true, state: { choice } })
    } catch (e) {
      setError(message(e))
      setPending(false)
    }
  }

  return <section className="panel panel-section">
    <h2 role="status">{choice ? 'Выбор принят' : 'Как поведёт себя сервис?'}</h2>
    {!choice ? <>
      <p>Передайте клавиатуру члену жюри. Нажмите цифру от 1 до 4 — выбранная карточка не подсветится.</p>
      <div className="lab-modes">
        {modes.map((mode, i) => <button type="button" key={mode.value} className="lab-mode"
          onClick={() => setChoice(mode.value)}>
          <kbd>{i + 1}</kbd><span><strong>{mode.name}</strong><small>{mode.description}</small></span>
        </button>)}
      </div>
    </> : <p>Режим скрыт. Сначала посмотрим на замеры и гипотезу Bendmark.</p>}
    <p className="hint">Нагрузка: {rates.join(' → ')} запр/с · по 3 с. Запуск заменит текущие настройки эмулятора.</p>
    {error && <p role="alert" className="alert">{error}</p>}
    <div className="actions">
      {choice && <>
        <button className="primary" disabled={pending} onClick={start}>{pending ? 'Запускаем…' : 'Запустить эксперимент'}</button>
        <button disabled={pending} onClick={() => { setChoice(null); setError('') }}>Изменить выбор</button>
      </>}
      {!pending && <Link to="/lab">В лабораторию</Link>}
    </div>
  </section>
}

function Round({ id }: { id: string }) {
  const { state, applyRun } = useRun(id)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function stop() {
    setPending(true)
    try {
      applyRun((await stopRun(id)).run)
    } catch (e) {
      setError(message(e))
    } finally {
      setPending(false)
    }
  }
  if (state.kind === 'loading') return <p role="status">Подключаемся к агентам…</p>
  if (state.kind === 'error') return <p role="alert">{state.message} <Link to="/lab/jury">Начать заново</Link></p>
  const { run } = state
  const done = !needsPolling(run)
  return <>
    <section className="panel panel-section">
      <h2 role="status">{done ? 'Результаты эксперимента' : run.status === 'completed' ? 'Анализируем замеры…'
        : 'Собираем замеры · ' + run.steps.length + ' из ' + run.scenario.steps.length}</h2>
      {state.offline && <p className="alert">Связь прервалась. Переподключаемся…</p>}
      <div className="jury-steps">
        {run.scenario.steps.map(({ target_rps }, i) => {
          const step = run.steps[i]
          return <div key={i}>
            <strong>{target_rps} запр/с</strong>
            <p>{step ? 'p99 · ' + formatNumber(step.latency_ms.p99, 1) + ' мс' : '—'}</p>
            <span className="hint">{step && 'Ошибки · ' + formatNumber(step.errors.rate_percent, 1) + ' %'}</span>
          </div>
        })}
      </div>
      {!done && run.status !== 'completed' && <button disabled={pending} onClick={stop}>Остановить</button>}
      {!done && error && <p role="alert">{error}</p>}
    </section>
    {done && (run.status === 'completed' ? <Verdict run={run} /> : <section className="panel panel-section">
      <p>{run.error || 'Эксперимент прерван. Диагноз не выставлен.'}</p>
      <Link to="/lab/jury">Начать заново</Link>
    </section>)}
  </>
}

const causes = { rejecting: 'reject', slow_responses: 'slow', saturation: 'saturation' } as const
const confidence = { low: 'низкая', medium: 'средняя', high: 'высокая' }

// Гипотеза строится только по результатам анализа, без настроек эмулятора.
function hypothesis({ analysis, ml_diagnosis: ml, steps, scenario }: Run) {
  if (steps.length !== scenario.steps.length || steps.some(s => s.skipped_count || !s.request_count))
    return { warning: 'Есть пропуски или неполные ступени. Данных недостаточно.' }
  const diagnosis = analysis?.diagnosis
  const rule = diagnosis?.status === 'no_limit' ? 'healthy'
    : diagnosis?.cause && diagnosis.cause !== 'inconclusive' ? causes[diagnosis.cause] : null
  if (ml && rule && ml.label !== rule)
    return { warning: 'Модель и правила расходятся. Однозначного ответа нет.' }
  if (diagnosis?.confidence === 'low' || diagnosis?.cause === 'inconclusive')
    return { warning: 'Анализатор не уверен в причине. Данных для уверенного ответа недостаточно.' }
  return { prediction: ml?.label ?? rule }
}

function Verdict({ run }: { run: Run }) {
  const [revealed, setRevealed] = useState(false)
  const { state } = useLocation()
  const { prediction, warning } = hypothesis(run)
  const ml = run.ml_diagnosis
  const diagnosis = run.analysis?.diagnosis
  const actual = run.emulator_configuration?.settings.mode
  return <section className="panel panel-section">
    <h2>{prediction ? 'Гипотеза: ' + modeName(prediction) : 'Недостаточно данных'}</h2>
    {warning && <p className="warning-text">{warning}</p>}
    {ml ? <p><strong>ML · {modeName(ml.label)}</strong> — пик очереди: {ml.measurements.peak_queue_length},
      доля отказов: {formatNumber(ml.measurements.rejected_fraction * 100, 1)} %,
      пик p99: {formatNumber(ml.measurements.peak_p99_ms, 1)} мс.</p>
      : <p className="hint">Оценка ML недоступна. Проверьте полноту телеметрии.</p>}
    <p><strong>Анализатор{diagnosis?.confidence && ' (уверенность: ' + confidence[diagnosis.confidence] + ')'} · </strong>
      {diagnosis?.explanation || run.analysis?.message || 'Нет диагноза'}</p>
    {diagnosis?.evidence.map((item, index) => <div key={index} className="hint">{item}</div>)}
    {revealed ? <>
      <div role="status" className="jury-answer">
        {!actual || (state?.choice && state.choice !== actual)
          ? 'Настройки прогона не подтверждают выбор жюри. Повторите эксперимент.'
          : <><strong>Выбор жюри: {modeName(actual)}</strong>
            <p>{!prediction ? 'Bendmark воздержался от ответа.' : prediction === actual
              ? 'Гипотеза совпала с выбором жюри.' : 'Гипотеза не подтвердилась.'}</p>
            {!prediction && ml && <p>{ml.label === actual
              ? 'Отдельный прогноз ML совпал с выбором.' : 'Отдельный прогноз ML не совпал с выбором.'}</p>}</>}
      </div>
      <div className="actions">
        <Link to="/lab/jury">Новый раунд</Link>
        <Link to={'/runs/' + run.id}>Полный отчёт</Link>
        <Link to="/lab">В лабораторию</Link>
      </div>
    </> : <button className="primary" onClick={() => setRevealed(true)}>Раскрыть выбор жюри</button>}
  </section>
}
