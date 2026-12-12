// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { json, mockFetch } from '../test/fetch'
import { RegressionSearch } from './RegressionSearch'

const commits = ['91f435e0c8de', '93467aafc0b3', 'dc66823e01fa', 'aa3e0a24f781']
const abstockCommits = ['d0e030efeebd', 'eb0b7acdb82c']
const work = {
  id: 'work', label: 'Обработка запроса',
  target: { method: 'GET', url: 'http://emulator:8080/work' },
  steps: [{ target_rps: 30, duration_seconds: 6 }], threshold_ms: 1000, margin_ms: 100,
}
const homepage = { ...work, id: 'homepage', label: 'Главная страница', target: { method: 'GET', url: 'http://abstock:8080/' } }
const negotiate = { ...homepage, id: 'negotiate', label: 'Согласование SignalR' }
const projects = [
  { id: 'emulator', label: 'Эмулятор', commits, scenarios: [work], reason: null },
  { id: 'abstock', label: 'ABStock', commits: abstockCommits, scenarios: [homepage, negotiate], reason: null },
]
const idle = { projects, latest_search: null, latest_selection: null }
const before = { commit: commits[1], status: 'normal', phase: 'boundary', reason: 'Замер', p99_ms: 62, report: 'before/run-1.json', reports: ['before/run-1.json'] }
const after = { commit: commits[2], status: 'slowdown', phase: 'confirmation', reason: 'Замер', p99_ms: 3485, report: 'after/run-1.json', reports: ['after/run-1.json'] }
const running = {
  status: 'running',
  project: 'emulator',
  scenario: 'work',
  commits,
  remaining_range: { fast: commits[1], slow: commits[2] },
  checking_commit: commits[2],
  target_rps: 30,
  threshold_ms: 1000,
  margin_ms: 100,
  checks: [before],
  attempts: [before, { commit: commits[2], phase: 'search', status: 'insufficient_data', reason: 'Близко к порогу', p99_ms: 1014, report: 'middle/run-1.json' }],
}

afterEach(() => vi.unstubAllGlobals())

it('меняет нагрузку и ждёт подтверждения остановки от API', async () => {
  let stopped = false
  const calls = mockFetch(({ url, method }) => {
    if (url.endsWith('/config')) return json(200, idle)
    if (url.endsWith('/demo/stop') && method === 'POST') {
      stopped = true
      return json(202, { status: 'stopping' })
    }
    if (method === 'POST') return json(201, { id: 'demo' })
    return json(200, stopped ? { ...running, status: 'cancelled', checking_commit: null } : running)
  })
  render(<RegressionSearch />)
  const user = userEvent.setup()
  const rate = await screen.findByLabelText('Замер · запр/с')
  await user.clear(rate)
  await user.type(rate, '45')
  await user.click(screen.getByText('Запустить поиск'))
  await user.click(await screen.findByText('Остановить поиск'))
  expect(calls.find(call => call.method === 'POST')?.body).toMatchObject({
    steps: [{ target_rps: 45, duration_seconds: 6 }],
  })
  await screen.findByText('Поиск остановлен', {}, { timeout: 2500 })
  expect(rate.hasAttribute('disabled')).toBe(false)
})

it.each([false, true])('показывает промежуточный и итоговый результат поиска (desktop=%s)', async (desktop) => {
  let polls = 0
  const calls = mockFetch(({ url, method }) => {
    if (url.endsWith('/config'))
      return json(200, idle)
    if (method === 'POST')
      return json(201, { id: 'demo' })
    if (url.endsWith('/regression.diff'))
      return new Response('+ srv.mu.Lock()')
    if (++polls === 1)
      return json(200, running)
    return json(200, {
      ...running,
      status: 'found',
      checking_commit: null,
      attempts: [...running.attempts, after],
      checks: [before, after],
      result: { first_slow_commit: commits[2], diff: 'regression.diff', before, after },
    })
  })

  render(<RegressionSearch desktop={desktop} />)
  const user = userEvent.setup()
  await user.selectOptions(await screen.findByLabelText('Начальный коммит'), commits[1])
  await user.click(screen.getByRole('button', { name: 'Запустить поиск' }))
  expect(calls.find((call) => call.method === 'POST')?.body).toEqual({ project: 'emulator', scenario: 'work', fast: commits[1], slow: commits[3], steps: work.steps })

  const timeline = await screen.findByRole('list', { name: 'Коммиты по порядку' })
  const checking = within(timeline).getByText('dc66823').closest('li')
  expect(checking?.getAttribute('aria-current')).toBe('step')
  expect(checking?.textContent).toContain('1 014 мс')
  expect(screen.getByText('Оставшийся диапазон', { exact: false })).toBeTruthy()

  expect(await screen.findByText('+ srv.mu.Lock()')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Отчёт 93467aa' }).getAttribute('href'))
    .toBe('/api/regression/searches/demo/files/before/run-1.json')
  expect(screen.getByRole('link', { name: 'Отчёт dc66823' }).getAttribute('href'))
    .toBe('/api/regression/searches/demo/files/after/run-1.json')
})

it('восстанавливает поиск после перехода на страницу и показывает причину остановки и диапазон', async () => {
  mockFetch(({ url }) => url.endsWith('/config')
    ? json(200, { ...idle, latest_search: 'demo' })
    : json(200, {
      ...running,
      checking_commit: null,
      status: 'insufficient_data',
      reason: 'Повторный замер не подтвердил границу.',
    }))

  render(<RegressionSearch />)
  expect((await screen.findByRole('alert')).textContent).toBe('Повторный замер не подтвердил границу.')
  expect(screen.getByText('93467aa…dc66823')).toBeTruthy()
  expect(screen.queryByRole('link', { name: 'Открыть diff' })).toBeNull()
})

it('при смене проекта предлагает только его сценарии и коммиты', async () => {
  const calls = mockFetch(({ method }) => method === 'POST'
    ? json(409, { detail: 'Поиск уже выполняется' })
    : json(200, idle))
  render(<RegressionSearch />)
  const user = userEvent.setup()
  await user.selectOptions(await screen.findByLabelText('Проект'), 'abstock')
  const scenario = screen.getByLabelText('Сценарий')
  expect(within(scenario).queryByRole('option', { name: work.label })).toBeNull()
  expect((screen.getByLabelText('Начальный коммит') as HTMLSelectElement).value).toBe(abstockCommits[0])
  expect((screen.getByLabelText('Конечный коммит') as HTMLSelectElement).value).toBe(abstockCommits[1])
  await user.selectOptions(scenario, 'negotiate')
  await user.click(screen.getByRole('button', { name: 'Запустить поиск' }))
  expect(calls.find((call) => call.method === 'POST')?.body)
    .toEqual({ project: 'abstock', scenario: 'negotiate', fast: abstockCommits[0], slow: abstockCommits[1], steps: negotiate.steps })
  expect((await screen.findByRole('alert')).textContent).toBe('Поиск уже выполняется')
})

it('показывает предупреждение, когда обе границы в норме', async () => {
  mockFetch(({ url }) => url.endsWith('/config')
    ? json(200, { ...idle, latest_search: 'demo' })
    : json(200, {
      ...running,
      status: 'insufficient_data',
      checking_commit: null,
      checks: [before, { ...after, phase: 'boundary', status: 'normal', p99_ms: 58 }],
      reason: 'Ожидалось замедление',
    }))

  render(<RegressionSearch />)
  const warning = await screen.findByText(/Обе границы в норме/)
  expect(warning.getAttribute('role')).toBe('status')
  expect(warning.textContent).toContain('Проверены только крайние коммиты')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText('Выбранный диапазон', { exact: false })).toBeTruthy()
})
