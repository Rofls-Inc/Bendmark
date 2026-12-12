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
const phaseLabels = {
  boundary: 'Граница',
  search: 'Поиск',
  confirmation: 'Повторная проверка',
} as const

type Phase = keyof typeof phaseLabels
type Attempt = Measurement & { phase: Phase; report: string; reason: string }
type Check = Measurement & { phase: Phase; reports: string[]; logs: string[] }
type Selection = { project: string; scenario: string; fast: string; slow: string; steps?: Scenario['steps'] }
type SearchResult = { first_slow_commit: string; diff: string; before: Check; after: Check }
type Search = {
  status: 'running' | 'found' | 'insufficient_data' | 'cancelled'
  steps?: Scenario['steps']
  project: string
  scenario: string
  commits: string[]
  remaining_range: { fast: string; slow: string }
  checking_commit: string | null
  target_rps: number
  threshold_ms: number
  margin_ms: number
  attempts: Attempt[]
  checks: Check[]
  result?: SearchResult
  reason?: string
}
type Scenario = {
  id: string
  label: string
  target: { method: string; url: string }
  steps: { target_rps: number; duration_seconds: number }[]
  threshold_ms: number
  margin_ms: number
}
type Project = { id: string; label: string; scenarios: Scenario[]; commits: string[]; reason: string | null }
type SearchConfig = { projects: Project[]; latest_search: string | null; latest_selection: Selection | null }

function selectProject(project: Project): Selection {
  return {
    project: project.id,
    scenario: project.scenarios[0].id,
    fast: project.commits[0] ?? '',
    slow: project.commits.at(-1) ?? '',
  }
}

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
  const [selection, setSelection] = useState<Selection | null>(null)
  const [id, setId] = useState<string | null>(null)
  const [search, setSearch] = useState<Search | null>(null)
  const [starting, setStarting] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [stopError, setStopError] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    void read('/config', { signal: controller.signal }).then(async (response) => {
      const loaded = await response.json() as SearchConfig
      if (controller.signal.aborted)
        return
      const latest = loaded.latest_selection
      const previous = loaded.projects.find((project) => project.id === latest?.project)
      const initial = previous ?? loaded.projects.find((project) => !project.reason) ?? loaded.projects[0]
      setConfig(loaded)
      setSelection(initial ? selectProject(initial) : null)
      if (latest && previous?.scenarios.some((scenario) => scenario.id === latest.scenario)
        && previous.commits.includes(latest.fast) && previous.commits.includes(latest.slow))
        setSelection(latest)
      setId(loaded.latest_search)
      setError('')
    }).catch(() => {
      if (!controller.signal.aborted)
        setError('Запустите локальный API командой python3 scripts/serve_regression.py.')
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
  const project = config?.projects.find(({ id }) => id === selection?.project)
  const scenario = project?.scenarios.find(({ id }) => id === selection?.scenario)
  const first = project && selection ? project.commits.indexOf(selection.fast) : -1
  const last = project && selection ? project.commits.indexOf(selection.slow) : -1
  const rangeValid = first >= 0 && first < last
  const steps = selection?.steps ?? scenario?.steps ?? []

  const stop = async () => {
    if (!id || stopping) return
    setStopping(true)
    setStopError('')
    try {
      await read(`/searches/${encodeURIComponent(id)}/stop`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      })
    } catch (error) {
      setStopping(false)
      setStopError(message(error))
    }
  }

  const start = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !rangeValid || !selection || !scenario)
      return
    setStarting(true)
    setStopping(false)
    setStopError('')
    setError('')
    try {
      const response = await read('/searches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...selection, steps }),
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
    <div className={desktop ? 'page desktop-page desktop-regressions' : 'page'}>
      <header className={desktop ? 'desktop-toolbar' : 'page-header'}>
        <h1 className={desktop ? 'desktop-title' : undefined}>Регрессии</h1>
      </header>
      <section className="panel" aria-labelledby="regression-heading">
        <h2 id="regression-heading">Поиск замедления по коммитам</h2>
        {config && project && selection && <form className="regression-form" onSubmit={(event) => void start(event)}>
          <div className="row">
            <Field label="Проект">
              <select value={selection.project} disabled={busy} onChange={(event) => {
                const next = config.projects.find(({ id }) => id === event.target.value)
                if (next)
                  setSelection(selectProject(next))
              }}>
                {config.projects.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
              </select>
            </Field>
            <Field label="Сценарий">
              <select value={selection.scenario} disabled={busy || Boolean(project.reason)}
                onChange={(event) => setSelection({ ...selection, scenario: event.target.value, steps: undefined })}>
                {project.scenarios.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
              </select>
            </Field>
          </div>
          {project.reason ? <p className="alert" role="status">{project.reason}</p> : <>
            {scenario && <p className="hint regression-target">
              <code>{scenario.target.method} {scenario.target.url}</code>
              {' · '}порог p99 {formatNumber(scenario.threshold_ms)} ± {formatNumber(scenario.margin_ms)} мс
            </p>}
            {steps.map((step, index) => {
              const title = index === steps.length - 1 ? 'Замер' : 'Разогрев'
              const change = (key: keyof typeof step, value: number) =>
                setSelection({ ...selection, steps: steps.map((item, i) =>
                  i === index ? { ...item, [key]: value } : item) })
              return <div className="row" key={index}>
                <Field label={`${title} · запр/с`}>
                  <input type="number" required min={1} max={1000} disabled={busy}
                    value={step.target_rps || ''}
                    onChange={(event) => change('target_rps', event.target.valueAsNumber)} />
                </Field>
                <Field label={`${title} · секунды`}>
                  <input type="number" required min={1} max={120} disabled={busy}
                    value={step.duration_seconds || ''}
                    onChange={(event) => change('duration_seconds', event.target.valueAsNumber)} />
                </Field>
              </div>
            })}
            <p className="hint">Для всех коммитов нагрузка одинакова. Сравниваем p99 на ступени замера.</p>
            <div className="row">
              <Field label="Начальный коммит">
                <select value={selection.fast} disabled={busy}
                  onChange={(event) => setSelection({ ...selection, fast: event.target.value })}>
                  {project.commits.map((commit) => <option key={commit} value={commit} title={commit}>{short(commit)}</option>)}
                </select>
              </Field>
              <Field label="Конечный коммит">
                <select value={selection.slow} disabled={busy}
                  onChange={(event) => setSelection({ ...selection, slow: event.target.value })}>
                  {project.commits.map((commit) => <option key={commit} value={commit} title={commit}>{short(commit)}</option>)}
                </select>
              </Field>
            </div>
            {!rangeValid && <p className="hint">Для правой границы выберите более поздний коммит.</p>}
            <div className="actions">
              <button type="submit" className={desktop ? undefined : 'primary'} disabled={busy || !rangeValid}>
                Запустить поиск
              </button>
              <button type="button" disabled={busy}
                onClick={() => setSelection({ ...selection, steps: undefined })}>Сбросить нагрузку</button>
            </div>
          </>}
        </form>}
        {search?.status === 'running' && <div className="actions">
          <button type="button" disabled={stopping} onClick={() => void stop()}>
            {stopping ? 'Останавливаем…' : 'Остановить поиск'}
          </button>
          {stopError && <p role="alert">{stopError}</p>}
        </div>}
        {!config && !error && <p role="status">Загружаем проекты…</p>}
        {error && <div className="actions regression-error">
          <p role="alert">{error}</p>
          {!config && <button type="button" onClick={() => {
            setError('')
            setRetry((value) => value + 1)
          }}>Подключиться снова</button>}
        </div>}
        {busy && !search && <p role="status">Запускаем поиск…</p>}
      </section>
      {id && search && <SearchProgress id={id} search={search}
        project={config?.projects.find(({ id }) => id === search.project)} />}
    </div>
  )
}

function SearchProgress({ id, search, project }: { id: string; search: Search; project?: Project }) {
  const { fast, slow } = search.remaining_range
  const lo = search.commits.indexOf(fast)
  const hi = search.commits.indexOf(slow)
  const measurements = new Map<string, Measurement>()
  for (const check of search.checks)
    measurements.set(check.commit, check)
  for (const attempt of search.attempts) {
    if (attempt.commit === search.checking_commit)
      measurements.set(attempt.commit, attempt)
  }
  const scenario = project?.scenarios.find(({ id }) => id === search.scenario)
  const boundariesNormal = search.status === 'insufficient_data' && search.checks.length === 2
    && search.checks.every((check) => check.phase === 'boundary' && check.status === 'normal')

  return (
    <section className="panel regression-progress">
      <h2>Ход поиска</h2>
      {search.status === 'cancelled' && <p role="status">Поиск остановлен</p>}
      {search.steps && <p className="hint">{search.steps.map(step =>
        `${step.target_rps} запр/с × ${step.duration_seconds} с`).join(' → ')}</p>}
      <div className="panel-head">
        <p className="hint">{project?.label ?? search.project} · {scenario?.label ?? search.scenario}
          {' · '}ступень {formatNumber(search.target_rps)} запр/с
          {' · '}порог p99 {formatNumber(search.threshold_ms)} ± {formatNumber(search.margin_ms)} мс
        </p>
        {search.status !== 'found' && <p className="hint">
          {boundariesNormal ? 'Выбранный диапазон' : 'Оставшийся диапазон'} <code>{short(fast)}…{short(slow)}</code>
        </p>}
      </div>
      <ol className="regression-commits" role="list" aria-label="Коммиты по порядку">
        {search.commits.map((commit, index) => {
          const check = measurements.get(commit)
          const active = commit === search.checking_commit
          const inRange = search.status !== 'found' && !boundariesNormal && index >= lo && index <= hi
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
      {boundariesNormal ? <p className="note warn" role="status">
        Обе границы в норме по p99. Проверены только крайние коммиты.
        {' '}Для поиска выберите конечный коммит с p99 выше {formatNumber(search.threshold_ms + search.margin_ms)} мс.
      </p> : search.status === 'insufficient_data' && <p className="alert" role="alert">{search.reason}</p>}
      {search.attempts.length > 0 && <details>
        <summary>Замеры ({search.attempts.length})</summary>
        <ul className="regression-attempts">
          {search.attempts.map((attempt) => <li key={attempt.report}>
            <span><code>{short(attempt.commit)}</code> · {phaseLabels[attempt.phase]} · {labels[attempt.status]}</span>
            <strong>{latency(attempt.p99_ms)}</strong>
            <a href={`${base}${filePath(id, attempt.report)}`} target="_blank" rel="noreferrer">Отчёт</a>
            <small>{attempt.reason}</small>
          </li>)}
        </ul>
      </details>}
      {search.status === 'insufficient_data' && search.checks
        .filter((check) => check.status === 'insufficient_data')
        .flatMap((check) => (check.logs ?? []).map((log) =>
          <a key={log} href={`${base}${filePath(id, log)}`} target="_blank" rel="noreferrer">
            {log.endsWith('build.log') ? 'Журнал сборки' : 'Журнал запуска'} {short(check.commit)}
          </a>,
        ))}
      {search.result && <RegressionResult key={id} id={id} result={search.result} />}
    </section>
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
