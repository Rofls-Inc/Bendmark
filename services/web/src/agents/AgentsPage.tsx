import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { axisProps, gridProps, tooltipProps } from '../components/chartStyle'
import { formatNumber } from '../run/view'
import { State } from '../components/State'
import { getPool, selectPool, startCalibration, stopCalibration, type AgentPool, type PoolAgent } from './api'
import { AgentCountControl } from './AgentCountControl'
import './agents.css'

const fmt = (n: number | null | undefined, digits = 0) => n == null ? '—' : formatNumber(n, digits)
const errorText = (e: unknown) => e instanceof Error ? e.message : 'Не удалось связаться с координатором'
const label = (agent: PoolAgent) => agent.connection === 'offline' ? 'Недоступен' : agent.connection === 'unsupported' ? 'Нет телеметрии' : agent.live?.running ? 'В работе' : agent.selected ? 'Готов' : 'Резерв'
function cpu(agent: PoolAgent, pool: AgentPool, before: AgentPool | null) {
  const old = before?.agents.find(a => a.number === agent.number && a.address === agent.address)?.live
  const elapsed = before ? (Date.parse(pool.sampled_at) - Date.parse(before.sampled_at)) / 1000 : 0
  if (old?.cpu_seconds == null || agent.live?.cpu_seconds == null || elapsed <= 0 || agent.live.cpu_seconds < old.cpu_seconds) return null
  return (agent.live.cpu_seconds - old.cpu_seconds) / elapsed * 100
}

export function AgentsPage({ desktop = false }: { desktop?: boolean }) {
  const [history, setHistory] = useState<{ time: string; cpu: number | null; rss: number | null; slots: number | null }[]>([])
  const [data, setData] = useState<{ current: AgentPool; previous: AgentPool | null } | null>(null)
  const [draft, setDraft] = useState<number | null>(null)
  const [rate, setRate] = useState(600)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [networkError, setNetworkError] = useState('')
  const [revision, refresh] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let previous: AgentPool | null = null
    async function poll() {
      try {
        const pool = await getPool(controller.signal)
        if (controller.signal.aborted) return
        setData(old => ({ current: pool, previous: old?.current ?? null }))
        const reporting = pool.agents.filter(a => a.live != null)
        const cpuSamples = reporting.map(a => cpu(a, pool, previous)).filter((v): v is number => v != null)
        const memorySamples = reporting.filter(a => a.live?.rss_bytes != null)
        const sample = {
          time: new Date(pool.sampled_at).toLocaleTimeString('ru-RU'),
          cpu: cpuSamples.length === pool.available ? cpuSamples.reduce((a, b) => a + b, 0) : null,
          rss: memorySamples.length === pool.available ? memorySamples.reduce((n, a) => n + (a.live?.rss_bytes ?? 0), 0) / 1048576 : null,
          slots: reporting.length === pool.available ? reporting.reduce((n, a) => n + (a.live?.active_slots ?? 0), 0) : null,
        }
        setHistory(old => [...old.slice(-119), sample])
        previous = pool
        setNetworkError('')
      } catch (e) {
        if (!controller.signal.aborted) setNetworkError(errorText(e))
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 2000)
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [revision])

  const pool = data?.current
  const selected = draft ?? pool?.selected ?? 1
  const calibration = pool?.calibration
  const running = calibration?.status === 'running'
  const locked = pending || running || !!networkError
  async function act(action: () => Promise<unknown>) {
    setPending(true); setError('')
    try { await action(); refresh(n => n + 1) }
    catch (e) { setError(errorText(e)) }
    finally { setPending(false) }
  }
  const reporting = pool?.agents.filter(a => a.live != null) ?? []
  const active = reporting.reduce((n, a) => n + (a.live?.active_slots ?? 0), 0)
  const slots = reporting.reduce((n, a) => n + (a.live?.slot_limit ?? 0), 0)
  const rss = reporting.filter(a => a.live?.rss_bytes != null)
  const totalRss = rss.reduce((n, a) => n + (a.live?.rss_bytes ?? 0), 0) / 1048576
  const cpuValues = pool ? reporting.map(a => cpu(a, pool, data?.previous ?? null)).filter((v): v is number => v != null) : []
  return <div className={desktop ? 'page desktop-page desktop-lab agents-page' : 'page agents-page'}>
    <header className={desktop ? 'desktop-toolbar' : 'page-header'}>
      <h1 className={desktop ? 'desktop-title' : undefined}>Агенты</h1>
      <span className="agent-live-indicator" data-stale={!!networkError}><i />{networkError ? 'Связь потеряна' : pool ? 'Обновление каждые 2 с' : 'Подключение'}</span>
    </header>
    {!pool ? <State kind={networkError ? 'error' : 'loading'} title={networkError || 'Получаем состояние агентов…'} /> : <>
      {networkError && <p className="agent-alert" role="alert">{networkError}. Показан последний полученный снимок.</p>}
      {error && <p className="agent-alert" role="alert">{error}</p>}
      <section className="agent-summary" aria-label="Сводка пула">
        <div className="agent-stat"><span>Подключено</span><strong>{pool.agents.filter(a => a.connection === 'online').length}<small> / {pool.available}</small></strong><span>Агентов с телеметрией</span></div>
        <div className="agent-stat"><span>Выбрано для прогона</span><strong>{pool.selected}</strong><span>{pool.available - pool.selected} в резерве</span></div>
        <div className="agent-stat"><span>Активные запросы</span><strong>{reporting.length ? active : '—'}<small> / {reporting.length ? slots : '—'}</small></strong><span>Слоты текущих ступеней</span></div>
        <div className="agent-stat"><span>CPU агентов</span><strong>{fmt(cpuValues.length ? cpuValues.reduce((a, b) => a + b, 0) : null, 1)}<small>%</small></strong><span>{cpuValues.length}/{pool.available} измерено · 100% = ядро</span></div>
        <div className="agent-stat"><span>Память RSS</span><strong>{fmt(rss.length ? totalRss : null, 1)}<small> МБ</small></strong><span>{rss.length}/{pool.available} измерено</span></div>
      </section>
      <div className="agent-config-grid">
        <section className="panel agent-config">
          <h2>Конфигурация пула</h2><p className="hint">Изменение применяется к новым прогонам. Уже поставленные в очередь сохраняют свою конфигурацию.</p>
          <AgentCountControl value={selected} max={pool.available} disabled={locked} onChange={setDraft} />
          <button type="button" className="primary" disabled={locked || selected === pool.selected} onClick={() => void act(async () => { await selectPool(selected); setDraft(null) })}>Применить</button>
          <details className="agent-expand"><summary>Увеличить физический пул</summary><p className="hint">В терминале из корня проекта, затем перезапустите стенд:</p><code>python3 scripts/agent_pool.py 8</code><code>docker compose -f docker-compose.yml -f docker-compose.agents.generated.yml up -d --build</code></details>
        </section>
        <section className="panel agent-config">
          <h2>Автоподбор конфигурации</h2><p className="hint">Две ступени на встроенной локальной цели. Выбираем минимальный пул, который держит заданный профиль без ошибок, с пропусками не более 0,1% и p99 ≤ 100 мс. Рекомендация не меняет ваш выбор автоматически.</p>
          <label htmlFor="agent-profile">Локальная нагрузка</label>
          <select id="agent-profile" value={rate} onChange={e => setRate(Number(e.target.value))} disabled={locked}><option value={120}>120 запр/с</option><option value={600}>600 запр/с</option><option value={1200}>1 200 запр/с</option><option value={3000}>3 000 запр/с</option><option value={6000}>6 000 запр/с</option><option value={10000}>10 000 запр/с</option><option value={12000}>12 000 запр/с</option></select>
          {running ? <button type="button" disabled={pending || !!networkError} onClick={() => void act(stopCalibration)}>Остановить подбор</button> : <button type="button" className="primary" disabled={locked || !pool.calibration_enabled} onClick={() => void act(async () => { await startCalibration(rate) })}>Запустить автоподбор</button>}
          {!pool.calibration_enabled && <p className="hint">Калибровка отключена в конфигурации стенда.</p>}
          {calibration && <div className="agent-calibration-state" aria-live="polite"><div><strong>{running ? `Проверяем ${calibration.testing ?? '…'} агентов` : calibration.recommended ? `Рекомендация: ${calibration.recommended} аг.` : 'Подбор завершён'}</strong><span>{calibration.results.length}/{calibration.candidates.length}</span></div><progress max={calibration.candidates.length} value={calibration.results.length} /><p className="hint">{calibration.message || (calibration.run_id ? <Link to={`/runs/${calibration.run_id}`}>Открыть текущий прогон →</Link> : 'Подготовка замера…')}</p>{!running && calibration.recommended != null && calibration.recommended !== pool.selected && <button type="button" disabled={locked} onClick={() => void act(async () => { await selectPool(calibration.recommended!); setDraft(null) })}>Применить рекомендацию</button>}</div>}
        </section>
      </div>
      <section className="agent-list"><div className="agent-section-heading"><h2>Состояние агентов</h2><span className="hint">Метрики текущей ступени · CPU процесса, не всей VM</span></div>
        <div className="agent-grid">{pool.agents.map(agent => { const live = agent.live; const use = live?.slot_limit ? live.active_slots / live.slot_limit * 100 : 0; const processor = cpu(agent, pool, data?.previous ?? null); return <article className="agent-tile" key={agent.number}>
          <div className="agent-tile-head"><div className="agent-icon" aria-hidden="true"><svg width="19" height="19" viewBox="0 0 24 24" fill="none"><rect x="5" y="4" width="14" height="7" rx="2" stroke="currentColor"/><rect x="5" y="13" width="14" height="7" rx="2" stroke="currentColor"/><path d="M8 7.5h2M8 16.5h2" stroke="currentColor" strokeLinecap="round"/></svg></div><div><h3>Agent {String(agent.number).padStart(2, '0')}</h3><span className="agent-address">{agent.address.replace('http://', '')}</span></div><span className="agent-status" data-status={agent.connection === 'online' ? live?.running ? 'busy' : 'ready' : 'offline'}><i />{label(agent)}</span></div>
          <div className="agent-slot"><span>Активные слоты</span><strong>{live ? `${live.active_slots} / ${live.slot_limit}` : '—'}</strong></div><div className="agent-meter" role="meter" aria-label={`Слоты агента ${agent.number}`} aria-valuenow={Math.min(100, use)} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${Math.min(use, 100)}%` }} /></div>
          <dl className="agent-tile-metrics"><div><dt>CPU</dt><dd>{fmt(processor, 1)}%</dd></div><div><dt>RSS</dt><dd>{fmt(live?.rss_bytes == null ? null : live.rss_bytes / 1048576, 1)} МБ</dd></div><div><dt>Завершено</dt><dd>{fmt(live?.completed)}</dd></div><div><dt>Пропуски</dt><dd data-warn={!!live?.skipped}>{fmt(live?.skipped)}</dd></div><div><dt>Ошибки</dt><dd data-warn={!!live?.errors}>{fmt(live?.errors)}</dd></div><div><dt>Ступень</dt><dd>{live?.step_index || '—'}</dd></div></dl>
          {live?.running && live.run_id && <Link className="agent-run-link" to={`/runs/${live.run_id}`}>Текущий прогон →</Link>}
        </article> })}</div>
      </section>
      {history.length > 1 && <section className="panel agent-results"><div className="agent-section-heading"><h2>История ресурсов пула</h2><span className="hint">Последние 120 снимков с момента открытия страницы</span></div>
        <div className="agent-history">{([{key: 'cpu', title: 'CPU · % одного ядра', color: 'var(--accent)'}, {key: 'rss', title: 'RSS · МБ', color: 'var(--series-throughput)'}, {key: 'slots', title: 'Активные запросы', color: 'var(--series-p99)'}] as const).map(metric => <div key={metric.key}><h3>{metric.title}</h3><ResponsiveContainer width="100%" height={150}><LineChart data={history}><CartesianGrid {...gridProps} /><XAxis dataKey="time" {...axisProps} minTickGap={45}/><YAxis {...axisProps} width={34}/><Tooltip {...tooltipProps} formatter={(value) => fmt(typeof value === 'number' ? value : null, 1)}/><Line dataKey={metric.key} name={metric.title} stroke={metric.color} strokeWidth={2} dot={false} isAnimationActive={false}/></LineChart></ResponsiveContainer></div>)}</div>
        <p className="hint">Разрывы — нет полного снимка пула. История не записывается на сервер.</p></section>}
      {!!calibration?.results.length && <section className="panel agent-results"><h2>Результаты калибровки · {calibration.rate} запр/с</h2><div className="agent-table-wrap"><table><thead><tr><th>Агенты</th><th>Успешные RPS</th><th>p99</th><th>Пропуски</th><th>Ошибки</th><th>Результат</th></tr></thead><tbody>{calibration.results.map(r => <tr key={r.run_id}><td><Link to={`/runs/${r.run_id}`}>{r.agent_count} аг.</Link>{calibration.recommended === r.agent_count && ' · выбор'}</td><td>{fmt(r.successful_rps, 1)}</td><td>{fmt(r.p99_ms, 1)} мс</td><td>{r.skipped}</td><td>{r.errors}</td><td className={r.passed ? 'agent-pass' : 'agent-fail'}>{r.passed ? 'Прошла' : 'Не прошла'}</td></tr>)}</tbody></table></div><p className="hint">Успешные RPS и p99 относятся к последней ступени. Пропуски и ошибки — сумма обеих. Это подбор под локальный профиль, а не предел внешнего сервиса.</p></section>}
    </>}
  </div>
}
