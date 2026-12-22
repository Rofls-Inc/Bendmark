import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { getRun, listRuns } from '../api/client'
import type { Run, RunList, RunSummary } from '../api/types'
import { Field } from '../components/Field'
import { State } from '../components/State'
import { formatRunDate } from '../run/view'
import { Comparison } from './Comparison'

type Compared = { beforeId: string; afterId: string } & (
  | { kind: 'ready'; before: Run; after: Run }
  | { kind: 'error'; message: string }
)

const pageSize = 50

export function ComparePage({ desktop = false }: { desktop?: boolean }) {
  const [params, setParams] = useSearchParams()
  const beforeId = params.get('before') ?? ''
  const afterId = params.get('after') ?? ''
  const [page, setPage] = useState<RunList | null>(null)
  const [listing, setListing] = useState(false)
  const [listError, setListError] = useState('')
  const [listAttempt, setListAttempt] = useState(0)
  const [pair, setPair] = useState<Compared | null>(null)
  const [pairAttempt, setPairAttempt] = useState(0)
  const distinct = Boolean(beforeId && afterId && beforeId !== afterId)
  const current = pair?.beforeId === beforeId && pair.afterId === afterId ? pair : null

  useEffect(() => {
    const controller = new AbortController()
    void listRuns({ limit: pageSize }, controller.signal).then((response) => {
      if (!controller.signal.aborted) {
        setPage(response)
        setListError('')
      }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted)
        setListError(errorMessage(error))
    })
    return () => controller.abort()
  }, [listAttempt])

  useEffect(() => {
    if (!distinct)
      return
    const controller = new AbortController()
    void Promise.all([getRun(beforeId, controller.signal), getRun(afterId, controller.signal)])
      .then(([before, after]) => {
        if (controller.signal.aborted)
          return
        if (before.status !== 'completed' || after.status !== 'completed') {
          setPair({ kind: 'error', beforeId, afterId, message: 'Выбери два завершённых прогона.' })
          return
        }
        setPair({ kind: 'ready', beforeId, afterId, before, after })
      }).catch((error: unknown) => {
        if (!controller.signal.aborted)
          setPair({ kind: 'error', beforeId, afterId, message: errorMessage(error) })
      })
    return () => controller.abort()
  }, [beforeId, afterId, distinct, pairAttempt])

  const select = (name: 'before' | 'after', value: string) => {
    const updated = new URLSearchParams(params)
    if (value)
      updated.set(name, value)
    else
      updated.delete(name)
    setParams(updated)
  }

  const more = async () => {
    if (listing || !page?.next_before)
      return
    setListing(true)
    setListError('')
    try {
      const next = await listRuns({ limit: pageSize, before: page.next_before })
      setPage({ runs: [...page.runs, ...next.runs], next_before: next.next_before })
    } catch (error: unknown) {
      setListError(errorMessage(error))
    } finally {
      setListing(false)
    }
  }

  const completed = page?.runs.filter((run) => run.status === 'completed') ?? []
  const baseline = current?.kind === 'ready' ? current.before : undefined
  const changed = current?.kind === 'ready' ? current.after : undefined
  return (
    <div className={desktop ? 'page desktop-page desktop-compare' : 'page'}>
      <header className={desktop ? 'desktop-toolbar' : 'page-header'}>
        {desktop ? <h1 className="desktop-title">Сравнение прогонов</h1> : <div><h1>Сравнение прогонов</h1></div>}
        {distinct && <div className="actions">
          <button type="button" onClick={() => setParams({ before: afterId, after: beforeId })}>Поменять местами</button>
        </div>}
      </header>
      <section className="panel" aria-label="Выбор прогонов">
        {desktop && <div className="panel-head compare-panel-head"><h2>До и после</h2></div>}
        <div className="grid even">
          <RunSelect label="До" runs={completed} selected={beforeId} other={afterId}
            fallback={baseline} desktop={desktop} onChange={(value) => select('before', value)} />
          <RunSelect label="После" runs={completed} selected={afterId} other={beforeId}
            fallback={changed} desktop={desktop} onChange={(value) => select('after', value)} />
        </div>
        {listError && <p className="alert" role="alert">{listError}</p>}
        {!page && (listError
          ? <div className="actions"><button type="button" onClick={() => {
            setListError('')
            setListAttempt((attempt) => attempt + 1)
          }}>Загрузить снова</button></div>
          : <p className="hint" role="status">Загружаем список прогонов…</p>)}
        {page?.next_before && <div className="actions">
          <button type="button" onClick={more} disabled={listing}>{listing ? 'Загружаем…' : 'Загрузить более ранние прогоны'}</button>
        </div>}
      </section>

      {distinct && !current && <State kind="loading" title="Загружаем отчёты…" />}
      {current?.kind === 'error' && <State kind="error" title={current.message}>
        <button type="button" onClick={() => {
          setPair(null)
          setPairAttempt((attempt) => attempt + 1)
        }}>Повторить</button>
      </State>}
      {baseline && changed && <Comparison key={`${beforeId}/${afterId}`} before={baseline} after={changed}
        desktop={desktop} />}
      {!distinct && <State kind="empty" title="Выбери два разных завершённых прогона" />}
    </div>
  )
}

function RunSelect({ label, runs, selected, other, fallback, desktop, onChange }: {
  label: string
  runs: RunSummary[]
  selected: string
  other: string
  fallback?: Run
  desktop: boolean
  onChange: (value: string) => void
}) {
  const field = (
    <Field label={label}>
      <select value={selected} onChange={(event) => onChange(event.target.value)}>
        <option value="">Выбери прогон</option>
        {selected && !runs.some((run) => run.id === selected) &&
          <option value={selected}>
            {fallback ? `${fallback.scenario.name} · ${formatRunDate(fallback.created_at)}` : selected.slice(0, 8)}
          </option>}
        {runs.map((run) => (
          <option key={run.id} value={run.id} disabled={run.id === other}>
            {run.scenario_name ?? run.id.slice(0, 8)} · {formatRunDate(run.created_at)}
          </option>
        ))}
      </select>
    </Field>
  )

  return desktop ? (
    <div className="compare-run-choice">
      {field}
      {fallback && (
        <Link to={`/runs/${encodeURIComponent(fallback.id)}`} aria-label={`Открыть отчёт «${label}»`}>Отчёт</Link>
      )}
    </div>
  ) : field
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Не удалось загрузить прогоны'
}
