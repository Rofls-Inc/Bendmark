import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { ApiError, createRun, getRun, stopRun, updateEmulatorConfiguration } from '../api/client'
import { FINAL_STATUSES, type Run } from '../api/types'
import { refreshRecent } from '../run/recent'
import { formatNumber } from '../run/view'
import {
  history, labels, pointName, points, queueSize, rates, scenario, seconds, serviceMs,
  settings, thresholdMs, verdict, workers, type Point,
} from './loadMap'
import './loadMap.css'

const message = (e: unknown) => e instanceof Error ? e.message : 'Ошибка связи со стендом'
type Active = { name: string; id: string }

export function LoadMapPage({ desktop = false }: { desktop?: boolean }) {
  const [runs, setRuns] = useState(new Map<string, Run>())
  const [point, select] = useState<Point>({ workers: 2, rate: 9 })
  const [active, setActive] = useState<Active | null>(null)
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const name = pointName(point)
  const current = runs.get(name)
  const busy = pending || loading || !!active
  const capacity = point.workers * 1000 / serviceMs

  useEffect(() => {
    const controller = new AbortController()
    history(controller.signal).then(found => {
      if (controller.signal.aborted) return
      setRuns(found)
      for (const [name, run] of found) {
        if (!FINAL_STATUSES.includes(run.status)) {
          setActive({ name, id: run.id })
          break
        }
      }
      setLoading(false)
    }).catch(e => {
      if (controller.signal.aborted) return
      setError(message(e))
      setLoading(false)
    })
    return () => controller.abort()
  }, [retry])

  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function poll(job: Active) {
      try {
        const run = await getRun(job.id, controller.signal)
        if (controller.signal.aborted) return
        setError('')
        if (FINAL_STATUSES.includes(run.status)) {
          setRuns(prev => new Map(prev).set(job.name, run))
          setActive(null)
          refreshRecent()
          return
        }
      } catch (e) {
        if (controller.signal.aborted) return
        setError(message(e))
        if (e instanceof ApiError && e.status === 404) {
          setActive(null)
          return
        }
      }
      timer = setTimeout(() => void poll(job), 1000)
    }
    void poll(active)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [active])

  async function start() {
    setPending(true)
    setError('')
    try {
      const config = await updateEmulatorConfiguration(settings(point))
      const run = await createRun(scenario(point, config.target_url))
      setActive({ id: run.id, name })
      refreshRecent()
    } catch (e) {
      setError(message(e))
    } finally {
      setPending(false)
    }
  }

  async function stop() {
    if (!active) return
    setPending(true)
    try {
      await stopRun(active.id)
    } catch (e) {
      setError(message(e))
    } finally {
      setPending(false)
    }
  }

  return <div className={desktop ? 'page desktop-page desktop-lab load-map' : 'page load-map'}>
    <header className={desktop ? 'desktop-toolbar' : 'page-header'}>
      <h1 className={desktop ? 'desktop-title' : undefined}>Карта нагрузки</h1>
      <Link to="/lab">В лабораторию</Link>
    </header>
    <section className="panel">
      <div className="actions">
        <h2>Обработчики × нагрузка</h2>
        <span className="hint">{loading ? 'Загружаем историю…' : `Точек с отчётом: ${runs.size} из ${workers.length * rates.length}`}</span>
      </div>
      <p className="hint">Насыщение · обработка {serviceMs} мс · очередь {queueSize} · одна ступень {seconds} с</p>
      <div className="map-scroll">
        <table aria-label="Результаты по числу обработчиков и нагрузке">
          <thead><tr><th scope="col">Пул ↓</th>{rates.map(rate => <th scope="col" key={rate}>{rate} запр/с</th>)}</tr></thead>
          <tbody>{workers.map(w => <tr key={w}>
            <th scope="row">{w}</th>
            {rates.map(rate => {
              const cell = { workers: w, rate }
              const key = pointName(cell)
              const run = runs.get(key)
              const kind = run && verdict(run, cell)
              const running = active?.name === key
              return <td key={rate}>
                {running ? <span className="map-cell measuring">Замер…</span> : run && kind
                  ? <Link className="map-cell" data-result={kind} to={'/runs/' + run.id}
                    aria-label={key + ' · ' + labels[kind] + ' · открыть отчёт'}>
                    {kind === 'ok' || kind === 'overload'
                      ? <><strong>{formatNumber(run.steps[0].latency_ms.p99, 0)} мс</strong><small>{labels[kind]}</small></>
                      : labels[kind]}
                  </Link>
                  : <button className="map-cell" aria-label={key} aria-pressed={key === name}
                    disabled={busy} onClick={() => select(cell)}>+</button>}
              </td>
            })}
          </tr>)}</tbody>
        </table>
      </div>
      <p className="hint">Зелёный — p99 до {thresholdMs} мс включительно, красный — выше порога или есть ошибки.
        Жёлтый — пропуски генератора или недостаточно данных.</p>
    </section>
    <section className="panel">
      <h2 aria-live="polite">{active ? 'Измеряем: ' + active.name : name}</h2>
      {!active && <p>Расчётная ёмкость пула ≈ {capacity} запр/с. {point.rate > capacity
        ? 'Ожидаем рост очереди.' : point.rate === capacity ? 'Нагрузка на границе ёмкости.' : 'Средняя нагрузка ниже ёмкости.'}</p>}
      <p className="hint">Выберите «+» для нового замера или откройте отчёт по заполненной ячейке.
        Запуск изменит настройки эмулятора.</p>
      {error && <p role="alert" className="alert">{error}</p>}
      <div className="actions">
        {active ? <>
          <button disabled={pending} onClick={stop}>Остановить</button>
          <Link to={'/runs/' + active.id}>Ход прогона</Link>
        </> : <>
          <button className="primary" disabled={busy} onClick={start}>
            {pending ? 'Запускаем…' : current ? 'Повторить замер' : 'Измерить точку'}
          </button>
          {current && <Link to={'/runs/' + current.id}>Отчёт: {labels[verdict(current, point)]}</Link>}
          <select aria-label="Точка для замера" value={name} disabled={busy} onChange={event => {
            const next = points.find(cell => pointName(cell) === event.target.value)
            if (next) select(next)
          }}>
            {points.map(cell => <option key={pointName(cell)} value={pointName(cell)}>
              Пул {cell.workers} · {cell.rate} запр/с
            </option>)}
          </select>
          <button disabled={busy} onClick={() => {
            setError('')
            setLoading(true)
            setRetry(n => n + 1)
          }}>Обновить карту</button>
        </>}
      </div>
    </section>
  </div>
}
