// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { json, mockFetch } from '../test/fetch'
import { RegressionSearch } from './RegressionSearch'

const commits = ['91f435e0c8de', '93467aafc0b3', 'dc66823e01fa', 'aa3e0a24f781']
const idle = { commits, latest_search: null }
const before = { commit: commits[1], status: 'normal', p99_ms: 62, reports: ['before/run-1.json'] }
const after = { commit: commits[2], status: 'slowdown', p99_ms: 3485, reports: ['after/run-1.json'] }
const running = {
  status: 'running',
  commits,
  remaining_range: { fast: commits[1], slow: commits[2] },
  checking_commit: commits[2],
  target_rps: 30,
  threshold_ms: 1000,
  checks: [before],
  attempts: [before, { commit: commits[2], status: 'insufficient_data', p99_ms: 1014 }],
}

afterEach(() => vi.unstubAllGlobals())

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
  await user.selectOptions(await screen.findByLabelText('Коммит до замедления'), commits[1])
  await user.click(screen.getByRole('button', { name: 'Запустить поиск' }))
  expect(calls.find((call) => call.method === 'POST')?.body).toEqual({ fast: commits[1], slow: commits[3] })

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
