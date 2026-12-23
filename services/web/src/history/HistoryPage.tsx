import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { listRuns } from '../api/client'
import type { RunSummary } from '../api/types'
import { Field } from '../components/Field'
import { State } from '../components/State'
import { formatRunDate } from '../run/view'
import { StatusBadge } from '../components/StatusBadge'
import './history.css'

const displaySize = 50

export function HistoryPage({ desktop = false }: { desktop?: boolean }) {
  const [revision, setRevision] = useState(0)
  return (
    <div className={desktop ? 'page desktop-page' : 'page'}>
      <header className={desktop ? 'desktop-toolbar' : 'page-header'}>
        <h1 className={desktop ? 'desktop-title' : undefined}>История прогонов</h1>
        <button type="button" onClick={() => setRevision(revision + 1)}>Обновить</button>
      </header>
      <History key={revision} />
    </div>
  )
}

function History() {
  const [params, setParams] = useSearchParams()
  const scenario = params.get('scenario') ?? ''
  const [runs, setRuns] = useState<RunSummary[]>([])
  const [before, setBefore] = useState<string | null | undefined>(undefined)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (before === null) return
    const controller = new AbortController()
    void listRuns({ limit: 100, before }, controller.signal).then((page) => {
      if (controller.signal.aborted) return
      if (page.next_before && page.next_before === before)
        throw new Error('Координатор вернул повторную страницу.')
      setRuns((previous) => previous.concat(page.runs))
      setBefore(page.next_before ?? null)
    }).catch((err: unknown) => {
      if (!controller.signal.aborted)
        setError(err instanceof Error ? err.message : 'Ошибка запроса')
    })
    return () => controller.abort()
  }, [before, attempt])

  const names = useMemo(() => {
    const unique = new Set(runs.map((run) => run.scenario_name).filter(Boolean))
    if (scenario) unique.add(scenario)
    return [...unique].sort((a, b) => a.localeCompare(b, 'ru'))
  }, [runs, scenario])
  const filtered = scenario ? runs.filter((run) => run.scenario_name === scenario) : runs

  return (
    <>
      {error && (
        <State kind="error" title={runs.length ? 'Не удалось загрузить более ранние прогоны' : 'Не удалось загрузить историю'}>
          <p>{error}</p>
          <button type="button" onClick={() => {
            setError('')
            setAttempt(attempt + 1)
          }}>Повторить загрузку</button>
        </State>
      )}
      {(runs.length > 0 || scenario) && (
        <RunList key={scenario} runs={filtered} scenario={scenario} names={names}
          onChange={(name) => setParams(name ? { scenario: name } : {})} />
      )}
      {!error && (before !== null ? (
        <State kind="loading" title={runs.length ? 'Загружаем более ранние прогоны…' : 'Загружаем историю…'} />
      ) : filtered.length === 0 && (
        <State kind="empty" title={scenario ? 'У этого сценария пока нет прогонов' : 'История прогонов пока пуста'}>
          {scenario
            ? <button type="button" onClick={() => setParams({})}>Все сценарии</button>
            : <Link to="/">Создать первый прогон</Link>}
        </State>
      ))}
    </>
  )
}

function RunList({ runs, scenario, names, onChange }: {
  runs: RunSummary[]
  scenario: string
  names: string[]
  onChange: (name: string) => void
}) {
  const navigate = useNavigate()
  const [selected, setSelected] = useState<string[]>([])
  const [visible, setVisible] = useState(displaySize)

  const compare = () => {
    const [after, before] = runs.filter((run) => selected.includes(run.id))
    const query = new URLSearchParams({ before: before.id, after: after.id })
    navigate(`/compare?${query}`)
  }

  return (
    <section className="panel history" aria-label="Список прогонов">
      <div className="history-tools">
        <Field label="Сценарий">
          <select value={scenario} onChange={(event) => onChange(event.target.value)}>
            <option value="">Все сценарии</option>
            {names.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        </Field>
        <div className="actions">
          <span className="hint" aria-live="polite">Выбрано {selected.length} из 2</span>
          <button type="button" className="primary" disabled={selected.length !== 2} onClick={compare}>Сравнить</button>
        </div>
      </div>
      <div className="panel-head">
        <h2>Прогоны · {runs.length}</h2>
        <span className="hint">Для сравнения отметьте два завершённых прогона</span>
      </div>
      {runs.length > 0 && (
        <ul className="history-list">
          {runs.slice(0, visible).map((run) => {
            const checked = selected.includes(run.id)
            const date = formatRunDate(run.created_at)
            const name = run.scenario_name || 'Без имени'
            const shortId = run.id.slice(0, 8)
            return (
              <li key={run.id}>
                <label>
                  <input type="checkbox" checked={checked} aria-label={`Сравнить ${name}, ${date}, ${shortId}`}
                    disabled={run.status !== 'completed' || (!checked && selected.length === 2)}
                    onChange={() => setSelected(checked ? selected.filter((id) => id !== run.id) : [...selected, run.id])} />
                </label>
                <Link to={`/runs/${encodeURIComponent(run.id)}`}>
                  <span className="history-name">{name}</span>
                  <time className="num" dateTime={run.created_at}>{date}</time>
                  <code className="hint" title={run.id}>{shortId}</code>
                  <StatusBadge status={run.status} />
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                </Link>
              </li>
            )
          })}
        </ul>
      )}
      {visible < runs.length && (
        <button type="button" onClick={() => setVisible(visible + displaySize)}>Показать более ранние прогоны</button>
      )}
    </section>
  )
}
