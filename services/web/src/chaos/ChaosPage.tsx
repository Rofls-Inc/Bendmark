import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { getRun, request, toError } from '../api/client'
import type { Run } from '../api/types'
import { refreshRecent } from '../run/recent'
import { formatNumber } from '../run/view'
import './chaos.css'

type Faults = { delay_ms: number; jitter_ms: number; drop_percent: number; reset_after_ms: number }
type Trial = {
  id: string
  plan: { rate: number; faults: Faults }
  status: 'running' | 'completed' | 'failed' | 'aborted'
  runs: string[]
  error: string | null
}
type Snapshot = { control: Faults & { remaining_ms: number }; trial: Trial | null }
const clean: Faults = { delay_ms: 0, jitter_ms: 0, drop_percent: 0, reset_after_ms: 0 }
const presets = [
  { title: 'Медленная сеть', values: { ...clean, delay_ms: 600, jitter_ms: 50 } },
  { title: 'Отказы', values: { ...clean, drop_percent: 50 } },
  { title: 'Обрывы', values: { ...clean, delay_ms: 500, reset_after_ms: 200 } },
]
const fields = [
  ['delay_ms', 'Задержка ответа', 3000, 'мс'],
  ['jitter_ms', 'Случайная добавка', 1000, 'мс'],
  ['drop_percent', 'Отказы соединений', 100, '%'],
  ['reset_after_ms', 'Обрыв через', 10000, 'мс'],
] as const
const stages = ['До сбоя', 'Во время', 'После сбоя']
const states = { running: 'Измеряем', completed: 'Завершён', aborted: 'Остановлен', failed: 'Ошибка' }
const message = (e: unknown) => e instanceof Error ? e.message : 'Ошибка связи'
const describe = (f: Faults) => fields.filter(([key]) => f[key] > 0)
  .map(([key, title, , unit]) => title + ': ' + f[key] + ' ' + unit).join(' · ') || 'Без искусственных сбоев'

export function ChaosPage({ desktop = false }: { desktop?: boolean }) {
  const [faults, setFaults] = useState<Faults>(presets[0].values)
  const [rate, setRate] = useState(12)
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [runs, setRuns] = useState<Run[]>([])
  const [error, setError] = useState('')
  const [offline, setOffline] = useState('')
  const [busy, setBusy] = useState(false)
  const [version, refresh] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>
    const cache = new Map<string, Run>()
    let last = ''
    async function poll() {
      let interval = 2000
      try {
        const response = await request('/api/chaos', { signal })
        if (!response.ok) throw await toError(response)
        const next: Snapshot = await response.json()
        if (signal.aborted) return
        setSnapshot(next)
        const trial = next.trial
        if (trial) {
          if (trial.status === 'running') interval = 800
          const reports = await Promise.all(trial.runs.map(async id => {
            const run = cache.get(id) ?? await getRun(id, signal)
            if (run.status === 'completed') cache.set(id, run)
            return run
          }))
          if (signal.aborted) return
          setRuns(reports)
          const key = trial.id + trial.status + trial.runs.length
          if (key !== last) refreshRecent()
          last = key
        }
        setOffline('')
      } catch (e) {
        if (signal.aborted) return
        setOffline(message(e))
      }
      timer = setTimeout(poll, interval)
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [version])

  async function send(path: string, method: string, data?: unknown) {
    setBusy(true)
    setError('')
    try {
      const response = await request('/api/chaos' + path, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      })
      if (!response.ok) throw await toError(response)
      if (path === '/trials') {
        const trial = await response.json() as Trial
        setSnapshot(prev => prev && { ...prev, trial })
      }
      refresh(n => n + 1)
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }

  const trial = snapshot?.trial
  const control = snapshot?.control
  const active = trial?.status === 'running'
  const locked = busy || active || !control
  const valid = Object.values(faults).some(v => v > 0)
  return <div className={desktop ? 'page desktop-page chaos' : 'page chaos'}>
    <header className={desktop ? 'desktop-toolbar' : 'page-header'}>
      <h1 className={desktop ? 'desktop-title' : undefined}>Симуляция аварий</h1>
      <Link to="/lab">Лаборатория</Link>
    </header>
    {(error || offline) && <p className="alert" role="alert">{error || offline}</p>}
    <section className="panel chaos-path">
      <strong>Агенты</strong><span>→</span>
      <div data-fault={!!control?.remaining_ms}>
        <strong>TCP-инжектор</strong>
        <span role="status">{offline ? 'Нет связи' : control ? describe(control) : 'Подключаемся…'}</span>
      </div>
      <span>→</span><strong>ABStock</strong>
    </section>
    <div className="chaos-grid">
      <section className="panel">
        <h2>Профиль сбоя</h2>
        <div className="actions">{presets.map(preset => <button key={preset.title} disabled={locked}
          onClick={() => setFaults(preset.values)}>{preset.title}</button>)}</div>
        {fields.map(([key, title, max, unit]) => <label key={key}>
          <span>{title}</span><strong>{faults[key]} {unit}</strong>
          <input type="range" min={0} max={max} step={unit === '%' ? 1 : 10} value={faults[key]}
            disabled={locked} onChange={e => setFaults({ ...faults, [key]: e.target.valueAsNumber })} />
        </label>)}
        <p className="hint">Задержка и разброс действуют на каждый фрагмент ответа. Отказы и таймер обрыва — на новые соединения. 0 отключает параметр.</p>
        <details>
          <summary>Ручное управление</summary>
          <p>Для обычного прогона укажите цель <code>http://abstock-chaos:8081/</code> и меняйте сбой здесь.</p>
          <div className="actions">
            <button disabled={locked || !valid} onClick={() => send('', 'PUT', faults)}>Применить на 60 с</button>
            <button disabled={locked} onClick={() => send('', 'PUT', clean)}>Восстановить сеть</button>
          </div>
          {!!control?.remaining_ms && <p>Автосброс через {Math.ceil(control.remaining_ms / 1000)} с</p>}
        </details>
      </section>
      <section className="panel">
        <h2>Эксперимент с восстановлением</h2>
        <p className="hint">Три прогона GET / по 5 с с одинаковой нагрузкой. Сбой включается только во втором прогоне. Запуск сбросит ручные настройки.</p>
        <label>Нагрузка <strong>{rate} запр/с</strong>
          <input type="range" min={1} max={100} disabled={locked} value={rate}
            onChange={e => setRate(e.target.valueAsNumber)} />
        </label>
        <div className="actions">
          {trial && active
            ? <button disabled={busy} onClick={() => send('/trials/' + trial.id + '/stop', 'POST')}>Остановить и восстановить сеть</button>
            : <button className="primary" disabled={locked || !valid}
              onClick={() => send('/trials', 'POST', { faults, rate })}>Запустить эксперимент</button>}
          {!valid && <span className="hint">Выберите хотя бы один сбой</span>}
        </div>
        {trial && <><strong>{states[trial.status]} · {trial.plan.rate} запр/с</strong>
          <p className="hint">{describe(trial.plan.faults)}</p>
          {trial.error && <p className="alert">{trial.error}</p>}</>}
        <Comparison trial={trial} runs={runs} />
      </section>
    </div>
  </div>
}

function Comparison({ trial, runs }: { trial?: Trial | null; runs: Run[] }) {
  const phases = stages.map((_, i) => runs.find(run => run.id === trial?.runs[i]))
  const steps = phases.map(run => run?.status === 'completed' ? run.steps[0] : undefined)
  const max = Math.max(1, ...steps.map(s => s?.latency_ms.p99 ?? 0))
  const [before, during, after] = steps
  const valid = steps.every(s => s && !s.skipped_count && s.request_count > 0)
  return <>
    <div className="chaos-chart">
      {stages.map((label, index) => {
        const run = phases[index]
        const step = steps[index]
        const p99 = step?.latency_ms.p99
        return <div key={label}>
          <span>{label}</span>
          <div className="chaos-bar"><i style={{ height: p99 !== undefined ? Math.max(2, 100 * p99 / max) + '%' : 0 }} /></div>
          <strong>{p99 !== undefined ? formatNumber(p99, 1) + ' мс' : '—'}</strong>
          <small>p99</small>
          <strong>{step ? formatNumber(step.errors.rate_percent, 1) + ' %' : '—'}</strong>
          <small>Ошибки</small>
          <strong>{step?.successful_rps_in_step != null ? formatNumber(step.successful_rps_in_step, 1) : '—'}</strong>
          <small>Успешных/с</small>
          {run && <Link to={'/runs/' + run.id}>{run.status === 'running' ? 'Идёт замер' : 'Отчёт'} →</Link>}
        </div>
      })}
    </div>
    {trial?.status === 'completed' && before && during && after && <div className="chaos-conclusion">
      {!valid ? 'Есть пропуски агента или пустые замеры. Повторите эксперимент.' : <>
        <strong>{after.errors.count === 0 && after.latency_ms.p99 <= 500
          ? 'После сброса: p99 в пределах 500 мс, ошибок нет.'
          : 'После сброса остались ошибки или p99 выше 500 мс.'}</strong>
        <p>Изменение p99 во время сбоя относительно первого замера: {formatNumber(during.latency_ms.p99 - before.latency_ms.p99, 1)} мс.
          После сброса: {formatNumber(after.latency_ms.p99 - before.latency_ms.p99, 1)} мс.</p>
      </>}
    </div>}
  </>
}
