import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { ValidationError, createRun } from '../api/client'
import type { Scenario, Step } from '../api/types'
import { getPool, type Calibration } from '../agents/api'
import { AgentCountControl } from '../agents/AgentCountControl'
import '../agents/agents.css'
import { Field } from '../components/Field'
import { State } from '../components/State'
import { refreshRecent } from '../run/recent'
import { formatDuration, formatNumber } from '../run/view'
import {
  METHODS,
  buildRequest,
  buildSteps,
  defaultForm,
  formFromScenario,
  formWarnings,
  mapServerErrors,
  methodHasBody,
  toScenario,
  totalSeconds,
  type FormErrors,
  type FormField,
  type FormWarnings,
  type ScenarioForm,
} from './form'

export function ScenarioPage({ desktop = false }: { desktop?: boolean }) {
  const navigate = useNavigate()
  const location = useLocation()
  // «Повторить» из отчёта передаёт сценарий прогона
  const [initial] = useState(() => {
    const scenario = (location.state as { scenario?: Scenario } | null)?.scenario
    return scenario ? formFromScenario(scenario) : null
  })
  const [form, setForm] = useState<ScenarioForm>(initial?.form ?? defaultForm)
  const [showSaved, setShowSaved] = useState(false)
  const [approximate, setApproximate] = useState(initial?.exact === false)
  const [serverErrors, setServerErrors] = useState<FormErrors>({})
  const [submitting, setSubmitting] = useState(false)
  const [agentCount, setAgentCount] = useState<number | undefined>()
  const [calibration, setCalibration] = useState<Calibration | null>(null)
  const [agentMax, setAgentMax] = useState<number | null>(null)
  const [agentError, setAgentError] = useState('')
  const [loadingAgents, setLoadingAgents] = useState(false)
  async function configureAgents() {
    setLoadingAgents(true); setAgentError('')
    try {
      const pool = await getPool()
      setAgentMax(pool.available); setAgentCount(pool.selected); setCalibration(pool.calibration)
    } catch { setAgentError('Не удалось получить конфигурацию пула.') }
    finally { setLoadingAgents(false) }
  }
  const headersDetails = useRef<HTMLDetailsElement>(null)

  const built = buildSteps(form)
  const request = buildRequest(form)
  const errors: FormErrors = {
    ...serverErrors,
    ...(built.ok ? {} : built.errors),
    ...(request.ok ? {} : request.errors),
  }
  const ready = built.ok && request.ok
  const peak = built.ok ? built.steps.at(-1)?.target_rps ?? 0 : 0
  const recommended = calibration?.status === 'completed' && calibration.rate >= peak * 1.2 && peak > 0
    ? calibration.recommended : null
  const warnings: FormWarnings = formWarnings(form, built.ok ? built.steps : null)
  const warn = (field: FormField) => (errors[field] ? undefined : warnings[field])
  const revealHeaders = Boolean(form.headers.trim() || errors.headers)

  useLayoutEffect(() => {
    if (revealHeaders && headersDetails.current)
      headersDetails.current.open = true
  }, [desktop, revealHeaders, errors.headers])

  const set = (field: FormField) => (value: string) => {
    setForm((prev) => ({ ...prev, [field]: value }))
    // Ошибка координатора относится к старому значению поля
    setServerErrors((prev) => ({ ...prev, [field]: undefined, form: undefined }))
  }

  const launch = async (scenario: Scenario) => {
    if (submitting)
      return
    setSubmitting(true)
    setServerErrors({})
    try {
      const scenario = toScenario(form, built.steps)
      const run = await createRun(scenario, agentCount)
      refreshRecent()
      navigate(`/runs/${run.id}`)
    } catch (err) {
      setServerErrors(err instanceof ValidationError
        ? mapServerErrors(err.fields)
        : { form: err instanceof Error ? err.message : 'Не удалось создать прогон' })
      setSubmitting(false)
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (built.ok && request.ok)
      void launch(toScenario(form, built.steps))
  }

  const chooseSaved = (saved: ScenarioForm, start: boolean) => {
    setForm(saved)
    setServerErrors({})
    setApproximate(false)
    setShowSaved(false)
    const plan = buildSteps(saved)
    if (start && plan.ok && buildRequest(saved).ok)
      void launch(toScenario(saved, plan.steps))
  }

  const headersField = (
    <Field label="Заголовки" error={errors.headers} hint="По одному на строку: Имя: значение">
      <textarea
        rows={3}
        value={form.headers}
        onChange={(e) => set('headers')(e.target.value)}
        placeholder="Content-Type: application/json"
        spellCheck={false}
      />
    </Field>
  )

  return (
    <form className={desktop ? 'page desktop-page desktop-scenario' : 'page'} onSubmit={submit} noValidate>
      <header className={desktop ? 'desktop-toolbar' : 'page-header'}>
        {desktop
          ? <h1 className="desktop-title">Новый прогон</h1>
          : <div>
              <p className="eyebrow">Новый прогон</p>
              <h1>{form.name.trim() || 'Новый сценарий'}</h1>
            </div>}
        <div className="actions">
          <button type="button" aria-expanded={showSaved} onClick={() => setShowSaved(!showSaved)}>
            Мои сценарии
          </button>
          <button type="submit" className="primary" disabled={!ready || submitting}>
            {submitting ? 'Запускаем…' : 'Запустить'}
          </button>
        </div>
      </header>

      {showSaved && <SavedScenarios form={form} submitting={submitting} onChoose={chooseSaved} />}
      {errors.form && <p className="alert" role="alert">{errors.form}</p>}
      {approximate && (
        <p className="note">
          Ступени прошлого прогона не укладываются в «от / до / шаг»: форма заполнена по первой и последней ступени.
        </p>
      )}

      <div className="grid scenario-grid">
        <section className="panel scenario-settings">
          <div className="panel-section scenario-panel">
            <div className="panel-head scenario-panel-head"><h2>Цель</h2></div>
            <Field label="Имя сценария" error={errors.name}>
              <input value={form.name} onChange={(e) => set('name')(e.target.value)} />
            </Field>
            <div className="row target">
              <Field label="Метод" error={errors.method}>
                <select value={form.method} onChange={(e) => set('method')(e.target.value)}>
                  {METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </Field>
              <Field
                label="URL"
                error={errors.url}
                warning={warn('url')}
                hint="Адрес должен быть доступен агенту, а не браузеру"
              >
                <input value={form.url} onChange={(e) => set('url')(e.target.value)} spellCheck={false} />
              </Field>
            </div>
            {desktop ? (
              <details className="scenario-headers" ref={headersDetails}>
                <summary>Заголовки запроса</summary>
                {headersField}
              </details>
            ) : headersField}
            {methodHasBody(form.method) && (
              <Field label="Тело" error={errors.body} hint="Отправляется в каждом запросе как есть">
                <textarea
                  rows={5}
                  value={form.body}
                  onChange={(e) => set('body')(e.target.value)}
                  placeholder='{"quantity": 5}'
                  spellCheck={false}
                />
              </Field>
            )}
          </div>

          <div className="panel-section scenario-panel">
            <div className="panel-head scenario-panel-head">
              <h2>{desktop ? 'Ступени нагрузки' : 'Нагрузка'}</h2>
              <p className="hint">{desktop ? 'Открытая модель' : 'открытая модель · ступени растут от «от» до «до» с шагом'}</p>
            </div>
            <div className="row scenario-ramp-fields">
              <Field label={desktop ? 'От, запр/с' : 'От'} unit={desktop ? undefined : 'запр/с'} error={errors.fromRps}>
                <input inputMode="decimal" value={form.fromRps} onChange={(e) => set('fromRps')(e.target.value)} />
              </Field>
              <Field label={desktop ? 'До, запр/с' : 'До'} unit={desktop ? undefined : 'запр/с'} error={errors.toRps}>
                <input inputMode="decimal" value={form.toRps} onChange={(e) => set('toRps')(e.target.value)} />
              </Field>
              <Field label={desktop ? 'Шаг, запр/с' : 'Шаг'} unit={desktop ? undefined : 'запр/с'} error={errors.stepRps}>
                <input inputMode="decimal" value={form.stepRps} onChange={(e) => set('stepRps')(e.target.value)} />
              </Field>
              <Field label={desktop ? 'Длительность, с' : 'Ступень'} unit={desktop ? undefined : 'с'}
                error={errors.durationSeconds} warning={warn('durationSeconds')}>
                <input
                  inputMode="decimal"
                  value={form.durationSeconds}
                  onChange={(e) => set('durationSeconds')(e.target.value)}
                />
              </Field>
            </div>
          </div>
          <div className="panel-section scenario-panel">
            <div className="panel-head scenario-panel-head"><h2>Агенты прогона</h2></div>
            {agentCount === undefined || agentMax === null
              ? <><p className="hint">Используется текущая конфигурация пула.</p><button type="button" disabled={loadingAgents || submitting} onClick={() => void configureAgents()}>{loadingAgents ? 'Загрузка…' : 'Выбрать количество вручную'}</button></>
              : <><AgentCountControl value={agentCount} max={agentMax} disabled={submitting} onChange={setAgentCount} /><button type="button" disabled={submitting} onClick={() => setAgentCount(undefined)}>Использовать общий пул</button><p className="hint">Выбор действует только на этот прогон.</p>
              {recommended != null && recommended <= agentMax ? <button type="button" disabled={submitting} onClick={() => setAgentCount(recommended)}>Выбрать по калибровке · {recommended} аг.</button> : <p className="hint">Для рекомендации нужна успешная локальная калибровка с запасом 20% относительно пика сценария.</p>}</>}
            {agentError && <p role="alert">{agentError}</p>}
          </div>
        </section>

        <section className="panel scenario-panel scenario-plan">
          <div className="panel-head scenario-panel-head">
            <h2>План прогона</h2>
            {built.ok && <span className="hint">{desktop ? `Ступеней: ${built.steps.length}` : `${built.steps.length} ступеней`}</span>}
          </div>
          {built.ok
            ? <Plan steps={built.steps} method={form.method} url={form.url} desktop={desktop} />
            : <State kind="empty" title="План не построен"><p className="muted">Исправьте ошибки в форме.</p></State>}
        </section>
      </div>
    </form>
  )
}

function Plan({ steps, method, url, desktop }: { steps: Step[]; method: string; url: string; desktop: boolean }) {
  const first = steps[0]
  const max = steps[steps.length - 1].target_rps
  const duration = formatDuration(totalSeconds(steps))
  const requests = steps.reduce((sum, s) => sum + s.target_rps * s.duration_seconds, 0)
  const target = `${method} ${url.trim() || '—'}`
  const bars = (
    <div className="bars">
      {steps.map((s, i) => (
        <div key={s.target_rps} className="bar-col" title={desktop ? `${formatNumber(s.target_rps, 3)} запр/с` : undefined}>
          <div className="bar-track">
            <div className="bar" style={{ height: `${(s.target_rps / max) * 100}%` }} />
          </div>
          {(!desktop || steps.length <= 8 || i === 0 || i === steps.length - 1) && (
            <span>{formatNumber(s.target_rps, desktop ? 3 : 0)}</span>
          )}
        </div>
      ))}
    </div>
  )

  return (
    <>
      {desktop ? (
        <>
          <div className="scenario-plan-overview">
            <div>
              <p className="label">Длительность</p>
              <p className="scenario-plan-duration num">{duration}</p>
            </div>
            <div>
              <p className="label">Нагрузка, запр/с</p>
              <p className="scenario-plan-range num">
                {formatNumber(first.target_rps, 3)}{steps.length > 1 && ` → ${formatNumber(max, 3)}`}
              </p>
            </div>
          </div>
          <figure className="scenario-plan-chart" aria-label="Расписание нагрузки по ступеням">
            {bars}
            <figcaption className="hint"><span>Время от начала</span><span>{duration}</span></figcaption>
          </figure>
        </>
      ) : (
        <>
          <div>
            <p className="big">{duration}</p>
            <p className="label">расчётная длительность</p>
          </div>
          {bars}
        </>
      )}
      {desktop ? (
        <dl className="scenario-plan-facts">
          <div className="scenario-plan-target">
            <dt>Цель</dt>
            <dd>{target}</dd>
          </div>
          <div>
            <dt>Запланировано запросов</dt>
            <dd>≈ {formatNumber(requests)}</dd>
          </div>
          <div>
            <dt>Длительность ступени</dt>
            <dd>{formatNumber(first.duration_seconds, 3)} с</dd>
          </div>
        </dl>
      ) : (
        <dl className="facts">
          <dt>Цель</dt>
          <dd>{target}</dd>
          <dt>Ступеней</dt>
          <dd>{steps.length}</dd>
          <dt>Запросов всего</dt>
          <dd>{formatNumber(requests)}</dd>
          <dt>Пиковая нагрузка</dt>
          <dd>{formatNumber(max)} запр/с</dd>
        </dl>
      )}
    </>
  )
}
