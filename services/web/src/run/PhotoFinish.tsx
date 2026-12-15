import { useEffect, useState } from 'react'
import { getRequestSamples, type RequestSample } from '../api/client'
import type { StepResult } from '../api/types'
import './photo-finish.css'

const second = (s: RequestSample) => Math.floor(s.scheduled_us / 1_000_000)
const total = (s: RequestSample) => s.finished_us - s.scheduled_us
const longest = (a: RequestSample, b: RequestSample) => total(a) >= total(b) ? a : b
const ms = (us: number) => (us / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 3 }) + ' мс'

export function PhotoFinish({ runId, steps }: { runId: string; steps: StepResult[] }) {
  const [open, setOpen] = useState(false)
  const [index, setIndex] = useState(() => steps.reduce((a, b) => a.latency_ms.p99 >= b.latency_ms.p99 ? a : b).index)
  const step = steps.find(s => s.index === index)!
  return <section className="panel finish">
    <div className="panel-head">
      <h2>Фотофиниш запросов</h2>
      <button aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Свернуть' : 'Разобрать запросы'}</button>
    </div>
    {open && <>
      <label>Ступень <select value={index} onChange={e => setIndex(Number(e.target.value))}>
        {steps.map(s => <option key={s.index} value={s.index}>№{s.index} · {s.target_rps} запр/с</option>)}
      </select></label>
      <Samples key={index} runId={runId} step={step} />
    </>}
  </section>
}

function Samples({ runId, step }: { runId: string; step: StepResult }) {
  const [data, setData] = useState<RequestSample[]>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    getRequestSamples(runId, step.index, controller.signal).then(setData).catch(() => {
      if (!controller.signal.aborted) setFailed(true)
    })
    return () => controller.abort()
  }, [runId, step.index])
  const [windowStart, setWindowStart] = useState<number>()
  if (failed) return <p role="alert">Не удалось загрузить запросы. Сверните раздел и откройте снова.</p>
  if (!data) return <p role="status">Загружаем запросы…</p>
  if (!data.length) return <p>Нет записанных запросов. Повторите прогон с обновлённым агентом.</p>
  const start = windowStart ?? second(data.reduce(longest))
  const seconds = [...new Set(data.map(second))]
  return <>
    <label>Интервал <select value={start} onChange={e => setWindowStart(Number(e.target.value))}>
      {seconds.map(t => <option key={t} value={t}>{t}–{Math.min(t + 1, step.duration_seconds)} с</option>)}
    </select></label>
    <p className="hint">За ступень сохранено {data.length} из {step.request_count} запросов.
      Каждый агент сохраняет самый долгий запрос в каждом из 128 равных интервалов.
      Время отсчитывается от начала ступени у каждого агента.</p>
    <Timeline key={start} start={start} rows={data.filter(s => second(s) === start)} />
  </>
}

function Timeline({ rows, start }: { rows: RequestSample[]; start: number }) {
  const [selected, select] = useState(() => rows.reduce(longest))
  const origin = start * 1_000_000
  const span = Math.max(1_000_000, ...rows.map(s => s.finished_us - origin))
  const pct = (us: number) => (100 * us / span) + '%'
  return <>
    <div className="finish-summary">
      <strong>Агент {selected.agent} · всего {ms(total(selected))}</strong>
      <span className="finish-wait">Ожидание у агента {ms(selected.started_us - selected.scheduled_us)}</span>
      <span className="finish-http">HTTP с учётом сети {ms(selected.finished_us - selected.started_us)}</span>
    </div>
    <p className="hint">План {ms(selected.scheduled_us)} → старт HTTP {ms(selected.started_us)} → конец {ms(selected.finished_us)}</p>
    <div className="finish-list">
      <div className="finish-line hint"><span>Агент</span><span className="finish-axis">
        <span>{start} с</span><span>{((origin + span) / 1e6).toFixed(3)} с</span>
      </span><span>Исход</span></div>
      {rows.map((s, i) => <button className="finish-line" key={i} aria-pressed={selected === s}
        onClick={() => select(s)} aria-label={`Агент ${s.agent}, план ${ms(s.scheduled_us)}, всего ${ms(total(s))}`}>
        <span>№{s.agent}</span>
        <span className="finish-track">
          <i style={{ left: pct(s.scheduled_us - origin), width: pct(s.started_us - s.scheduled_us) }} />
          <i style={{ left: pct(s.started_us - origin), width: pct(s.finished_us - s.started_us) }} />
        </span>
        <span style={{ color: s.timed_out || !s.http_code || s.http_code >= 400 ? 'var(--bad)' : 'var(--ok)' }}>
          {s.timed_out ? 'Таймаут' : s.http_code || 'Сбой'}
        </span>
      </button>)}
    </div>
  </>
}
