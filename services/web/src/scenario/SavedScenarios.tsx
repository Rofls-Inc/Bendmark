import { useState } from 'react'
import { buildRequest, buildSteps, defaultForm, METHODS, methodHasBody, type ScenarioForm } from './form'

const storageKey = 'bendmark.scenarios.v1'

function valid(form: ScenarioForm) {
  try {
    const url = new URL(form.url)
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(form.name.trim())
      && METHODS.some((method) => method === form.method) && buildSteps(form).ok && buildRequest(form).ok
  } catch {
    return false
  }
}

function readSaved(): ScenarioForm[] | null {
  try {
    const entries = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    if (Array.isArray(entries) && entries.every((entry) =>
      Object.keys(defaultForm).every((key) => typeof entry?.[key] === 'string') && valid(entry)))
      return entries
  } catch {
    // Браузер может запрещать доступ к хранилищу
  }
  return null
}

export function SavedScenarios({ form, submitting, onChoose }: {
  form: ScenarioForm
  submitting: boolean
  onChoose: (saved: ScenarioForm, launch: boolean) => void
}) {
  const [saved, setSaved] = useState(readSaved)
  const [notice, setNotice] = useState('')
  const [failed, setFailed] = useState(false)
  const name = form.name.trim()
  const exists = saved?.some((entry) => entry.name === name)

  function update(remove?: string) {
    const current = readSaved()
    if (!current) {
      setSaved(null)
      return
    }
    const next = current.filter((entry) => entry.name !== (remove ?? name))
    if (remove === undefined)
      next.unshift({ ...form, name, body: methodHasBody(form.method) ? form.body : '' })
    try {
      localStorage.setItem(storageKey, JSON.stringify(next))
      setSaved(next)
      setNotice(remove === undefined ? `Сценарий «${name}» сохранён` : `Сценарий «${remove}» удалён`)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }

  if (!saved)
    return <p className="alert" role="alert">Не удалось прочитать сценарии в этом браузере. Новый прогон по-прежнему доступен.</p>

  const ready = valid(form)
  return (
    <section className="panel saved-scenarios" aria-label="Мои сценарии">
      <div className="panel-head">
        <h2>Мои сценарии · {saved.length}</h2>
        <button type="button" disabled={!ready || submitting} onClick={() => update()}>
          {exists ? 'Заменить сценарий' : 'Сохранить сценарий'}
        </button>
      </div>
      <span className="hint">Сценарии сохраняются только в этом браузере, включая URL, заголовки и тело запроса.
        Не сохраняйте пароли и токены.</span>
      {!ready && <span className="hint">Для сохранения укажите имя, URL с http или https и проверьте параметры прогона.</span>}
      {failed
        ? <span className="error" role="alert">Не удалось записать изменения в хранилище браузера.</span>
        : notice && <span className="hint" role="status">{notice}</span>}
      {saved.map((entry) => (
        <div className="panel-head saved-entry" key={entry.name}>
          <div>
            <h2>{entry.name}</h2>
            <span className="hint">{entry.method} {entry.url} · {entry.fromRps} → {entry.toRps} запр/с</span>
          </div>
          <div className="actions">
            <button type="button" disabled={submitting} onClick={() => onChoose(entry, false)}>Открыть</button>
            <button type="button" disabled={submitting} onClick={() => onChoose(entry, true)}
              aria-label={`Запустить ${entry.name}`}>Запустить</button>
            <button type="button" disabled={submitting} onClick={() => {
              if (window.confirm(`Удалить сценарий «${entry.name}» из этого браузера?`)) update(entry.name)
            }}>Удалить</button>
          </div>
        </div>
      ))}
    </section>
  )
}
