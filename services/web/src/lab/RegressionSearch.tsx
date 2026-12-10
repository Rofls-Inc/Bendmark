import { useEffect, useState, type FormEvent } from 'react'
import { Field } from '../components/Field'
import { formatNumber } from '../run/view'

const base = '/api/regression'
const labels = {
  normal: 'Норма',
  slowdown: 'Замедление',
  insufficient_data: 'Недостаточно данных',
} as const

type Verdict = keyof typeof labels
type Measurement = { commit: string; status: Verdict; p99_ms: number | null }
type Check = Measurement & { reports: string[] }
type SearchResult = { first_slow_commit: string; diff: string; before: Check; after: Check }
type Search = {
  status: 'running' | 'found' | 'insufficient_data'
  commits: string[]
  remaining_range: { fast: string; slow: string }
  checking_commit: string | null
  target_rps: number
  threshold_ms: number
  attempts: Measurement[]
  checks: Check[]
  result?: SearchResult
  reason?: string
}
type SearchConfig = { commits: string[]; latest_search: string | null }

async function read(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(`${base}${path}`, init)
  if (response.ok)
    return response
  const body: { detail?: string } | null = await response.json().catch(() => null)
  throw new Error(body?.detail ?? 'API поиска недоступен')
}

const short = (commit: string) => commit.slice(0, 7)
const latency = (p99: number | null) => p99 === null ? '—' : `${formatNumber(p99, 2)} мс`
const message = (error: unknown) => error instanceof Error ? error.message : 'Запрос не выполнен'
const filePath = (id: string, file: string) =>
  `/searches/${encodeURIComponent(id)}/files/${file.split('/').map(encodeURIComponent).join('/')}`

export function RegressionSearch({ desktop = false }: { desktop?: boolean }) {
  const [config, setConfig] = useState<SearchConfig | null>(null)
  const [retry, setRetry] = useState(0)
  const [fast, setFast] = useState('')
  const [slow, setSlow] = useState('')
  const [id, setId] = useState<string | null>(null)
  const [search, setSearch] = useState<Search | null>(null)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    void read('/config', { signal: controller.signal }).then(async (response) => {
      const loaded = await response.json() as SearchConfig
      if (controller.signal.aborted)
        return
      setConfig(loaded)
      setFast(loaded.commits[0])
      setSlow(loaded.commits[loaded.commits.length - 1])
      setId(loaded.latest_search)
      setError('')
    }).catch(() => {
      if (!controller.signal.aborted)
        setError('Запусти локальный API командой python3 scripts/serve_emulator_regression.py.')
    })
    return () => controller.abort()
  }, [retry])

  useEffect(() => {
    if (!id)
      return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const response = await read(`/searches/${encodeURIComponent(id)}`, { signal: controller.signal })
        const progress = await response.json() as Search
        if (controller.signal.aborted)
          return
        setSearch(progress)
        setError('')
        if (progress.status !== 'running')
          return
      } catch (error) {
        if (controller.signal.aborted)
          return
        setError(message(error))
      }
      timer = setTimeout(() => void poll(), 750)
    }
    void poll()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [id])

  const busy = starting || (id !== null && (!search || search.status === 'running'))
  const rangeValid = config !== null && config.commits.indexOf(fast) < config.commits.indexOf(slow)

  const start = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !rangeValid)
      return
    setStarting(true)
    setError('')
    try {
      const response = await read('/searches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fast, slow }),
      })
      const launched = await response.json() as { id: string }
      setSearch(null)
      setId(launched.id)
    } catch (error) {
      setError(message(error))
    } finally {
      setStarting(false)
    }
  }

  return (
    <section className="panel lab-regression" aria-labelledby="regression-heading">
      <div className="panel-head lab-panel-head">
        <h2 id="regression-heading">Поиск замедления по коммитам</h2>
        {desktop && (error ? <span className="warning-text">{config ? 'Ошибка запроса' : 'API недоступен'}</span>
          : config && <span className="hint">{busy ? 'Идёт поиск' : 'API подключён'}</span>)}
      </div>
      {config ? <form className="row lab-regression-form" onSubmit={(event) => void start(event)}>
        <Field label="Коммит до замедления">
          <select value={fast} disabled={busy} onChange={(event) => setFast(event.target.value)}>
            {config.commits.map((commit) => <option key={commit} value={commit}>{short(commit)}</option>)}
          </select>
        </Field>
        <Field label="Коммит после замедления">
          <select value={slow} disabled={busy} onChange={(event) => setSlow(event.target.value)}>
            {config.commits.map((commit) => <option key={commit} value={commit}>{short(commit)}</option>)}
          </select>
        </Field>
        <div className="actions regression-start">
          <button type="submit" className={desktop ? undefined : 'primary'} disabled={busy || !rangeValid}>Запустить поиск</button>
        </div>
      </form> : !error && <p role="status">Загружаем коммиты…</p>}
      {config && !rangeValid && <p className="hint">Выбери более поздний коммит в правой границе.</p>}
      {error && <div className="actions lab-regression-error">
        <p role="alert">{error}</p>
        {!config && <button type="button" onClick={() => {
          setError('')
          setRetry((value) => value + 1)
        }}>Подключиться снова</button>}
      </div>}
      {busy && !search && <p role="status">Запускаем поиск…</p>}
      {id && search && <SearchProgress id={id} search={search} />}
    </section>
  )
}

function SearchProgress({ id, search }: { id: string; search: Search }) {
  const { fast, slow } = search.remaining_range
  const lo = search.commits.indexOf(fast)
  const hi = search.commits.indexOf(slow)
  const measurements = new Map<string, Measurement>()
  for (const check of search.attempts)
    measurements.set(check.commit, check)
  for (const check of search.checks) {
    if (!measurements.has(check.commit))
      measurements.set(check.commit, check)
  }

  return (
    <div className="panel-section regression-progress">
      <div className="panel-head">
        <p className="hint">Ступень {formatNumber(search.target_rps)} запр/с · порог p99 {formatNumber(search.threshold_ms)} мс</p>
        {search.status !== 'found' && <p className="hint">Оставшийся диапазон <code>{short(fast)}…{short(slow)}</code></p>}
      </div>
      <ol className="regression-commits" role="list" aria-label="Коммиты по порядку">
        {search.commits.map((commit, index) => {
          const check = measurements.get(commit)
          const active = commit === search.checking_commit
          const inRange = search.status !== 'found' && index >= lo && index <= hi
          const found = commit === search.result?.first_slow_commit
          return <li key={commit} className="regression-commit" data-range={inRange} data-found={found}
            data-status={check?.status} aria-current={active ? 'step' : undefined}>
            <div className="regression-commit-heading">
              <code title={commit}>{short(commit)}</code>
              <span className="regression-commit-dot" aria-hidden="true" />
            </div>
            <strong>{check ? latency(check.p99_ms) : <span aria-label="Без замера">—</span>}</strong>
            {(active || found || check) && <small>
              {active ? 'Проверяем' : found ? 'Регрессия' : check && labels[check.status]}
            </small>}
          </li>
        })}
      </ol>
      {search.status === 'running' && <p className="hint" role="status">
        {search.checking_commit ? `Проверяем ${short(search.checking_commit)}` : 'Поиск выполняется'}
        {' · '}замеров {search.attempts.length}
      </p>}
      {search.status === 'insufficient_data' && <p className="alert" role="alert">{search.reason}</p>}
      {search.result && <RegressionResult key={id} id={id} result={search.result} />}
    </div>
  )
}

function RegressionResult({ id, result }: { id: string; result: SearchResult }) {
  const path = filePath(id, result.diff)
  const [diff, setDiff] = useState<string | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    void read(path, { signal: controller.signal })
      .then((response) => response.text())
      .then((text) => {
        if (!controller.signal.aborted)
          setDiff(text)
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setError(message(error))
      })
    return () => controller.abort()
  }, [path])

  return <section className="panel-section">
    <h3>Первый медленный коммит <code title={result.first_slow_commit}>{short(result.first_slow_commit)}</code></h3>
    <div className="row">
      {([['До замедления', result.before], ['После замедления', result.after]] as const).map(([label, check]) => {
        const report = check.reports[check.reports.length - 1]
        return <div key={label} className="regression-comparison">
          <span className="muted">{label}</span>
          <strong>p99 {latency(check.p99_ms)}</strong>
          <a href={`${base}${filePath(id, report)}`} target="_blank" rel="noreferrer">Отчёт {short(check.commit)}</a>
        </div>
      })}
    </div>
    <div className="panel-head">
      <h3>Изменения в коммите</h3>
      <a href={`${base}${path}`} target="_blank" rel="noreferrer">Открыть diff</a>
    </div>
    {error ? <p role="alert">{error}</p> : diff === null
      ? <p role="status">Загружаем diff…</p>
      : <pre className="regression-diff" tabIndex={0} aria-label="Изменения в коммите">{diff}</pre>}
  </section>
}
