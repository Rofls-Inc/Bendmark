import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router'
import { request, toError } from '../api/client'
import type { RunStatus, StepResult } from '../api/types'
import { refreshRecent } from './recent'
import { formatNumber } from './view'
import './investigation.css'

type Probe = { title: string; rate: number; run_id: string | null; status: RunStatus | null; step: StepResult | null }
type Report = {
  status: 'ready' | 'running' | 'aborted' | 'incomplete' | 'completed'
  verdict: string
  advice: string
  probes: Probe[]
}

const statusText = { created: 'В очереди', running: 'Замер', completed: 'Готово', failed: 'Ошибка', aborted: 'Остановлен' }
const message = (e: unknown) => e instanceof Error ? e.message : 'Ошибка запроса'

export function InvestigationPage({ desktop = false }: { desktop?: boolean }) {
  const { id } = useParams()
  return <div className={desktop ? 'page desktop-page investigation' : 'page investigation'}>
    <header className={desktop ? 'desktop-toolbar' : 'page-header'}>
      <h1 className={desktop ? 'desktop-title' : undefined}>AI-инженер · ABStock</h1>
      <Link to={'/runs/' + id}>К исходному отчёту</Link>
    </header>
    {id && <Investigation key={id} id={id} />}
  </div>
}

function Investigation({ id }: { id: string }) {
  const path = '/api/runs/' + encodeURIComponent(id) + '/investigation'
  const [report, setReport] = useState<Report>()
  const [version, reload] = useState(0)
  const [error, setError] = useState('')
  const [offline, setOffline] = useState('')
  const [busy, setBusy] = useState<string>()
  const [answer, setAnswer] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const response = await request(path, { signal })
        if (!response.ok) throw await toError(response)
        const result: Report = await response.json()
        if (signal.aborted) return
        setReport(result)
        setOffline('')
        if (result.status === 'running') timer = setTimeout(poll, 1200)
        else if (result.status !== 'ready') refreshRecent()
      } catch (e) {
        if (!signal.aborted) setOffline(message(e))
      }
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [path, version])

  async function send(action: 'start' | 'stop' | 'explanation') {
    setBusy(action)
    setError('')
    try {
      const response = await request(action === 'start' ? path : path + '/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      })
      if (!response.ok) throw await toError(response)
      if (action === 'explanation') setAnswer((await response.json()).text)
      else {
        setAnswer('')
        if (action === 'start') setReport(await response.json())
        refreshRecent()
        reload(n => n + 1)
      }
    } catch (e) {
      setError(message(e))
    } finally { setBusy(undefined) }
  }

  const running = report?.status === 'running'
  const peak = Math.max(1, ...(report?.probes.map(p => p.step?.latency_ms.p99 ?? 0) ?? []))
  return <>
    {offline && <div role="alert" className="actions">{offline}
      <button onClick={() => reload(n => n + 1)}>Обновить</button>
    </div>}
    {!report && !offline && <p role="status">Загружаем план…</p>}
    {report && <>
      <section className="panel">
        <div className="panel-head">
          <h2 role="status">{report.verdict}</h2>
          {running
            ? <button disabled={!!busy} onClick={() => send('stop')}>Остановить серию</button>
            : <button disabled={!!busy || !!offline} className="primary" onClick={() => send('start')}>
              {report.status === 'ready' ? 'Начать расследование' : 'Повторить серию'}
            </button>}
        </div>
        {report.advice && <p>{report.advice}</p>}
        <p className="hint">{report.probes.length - 1} контрольных прогона GET / по 5 с. Повторяем нагрузку исходной ступени,
          снижаем её вдвое{report.probes.length === 5 && ', обходим прокси'} и возвращаемся к исходным условиям.
          Используются текущие настройки стенда.</p>
        <div className="probe-scroll">
          <table>
            <thead><tr><th>Проверка</th><th>Запр/с</th><th>p99, мс</th><th>Ошибки</th><th>Успешных/с</th><th>Отчёт</th></tr></thead>
            <tbody>{report.probes.map(({ title, rate, run_id, step, status }) => <tr key={title}>
              <th scope="row">{title}</th>
              <td>{formatNumber(rate, 2)}</td>
              <td>{step ? <div className="probe-delay">
                <i data-high={step.latency_ms.p99 > 500} style={{ width: Math.max(1, 100 * step.latency_ms.p99 / peak) + '%' }} />
                <span>{formatNumber(step.latency_ms.p99, 1)}</span>
              </div> : '—'}</td>
              <td className={step && step.errors.rate_percent > 1 ? 'warning-text' : ''}>
                {step ? formatNumber(step.errors.rate_percent, 2) + ' %' : '—'}
              </td>
              <td>{step?.successful_rps_in_step != null ? formatNumber(step.successful_rps_in_step, 2) : '—'}</td>
              <td>{status && run_id ? <Link to={'/runs/' + run_id}>{step?.skipped_count ? 'Пропуски' : statusText[status]} →</Link> : '—'}</td>
            </tr>)}</tbody>
          </table>
        </div>
        <p className="hint">Пороги проверки: p99 выше 500 мс или больше 1% ошибок. Вывод строится по измерениям.
          При пропусках агента или неполной серии причину не определяем.</p>
      </section>
      {report.status === 'completed' && <section className="panel">
        <div className="panel-head">
          <h2>Разбор GPT</h2>
          <button disabled={!!busy} onClick={() => send('explanation')}>
            {busy === 'explanation' ? 'Анализируем…' : answer ? 'Обновить разбор' : 'Объяснить результаты'}
          </button>
        </div>
        {answer ? <p className="probe-answer">{answer}</p>
          : <p className="hint">По кнопке отправим в GPT замеры серии и вывод для разбора альтернативных причин и следующего эксперимента.</p>}
      </section>}
    </>}
    {error && <p role="alert" className="alert">{error}</p>}
  </>
}
