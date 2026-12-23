// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { json, mockFetch } from '../test/fetch'
import { ChaosPage } from './ChaosPage'

const control = { delay_ms: 0, jitter_ms: 0, drop_percent: 0, reset_after_ms: 0, remaining_ms: 0 }
const plan = { rate: 12, faults: { ...control, drop_percent: 50 } }

afterEach(() => vi.unstubAllGlobals())

it('показывает три отдельных отчёта после возврата на страницу', async () => {
  const ids = ['before', 'fault', 'after']
  mockFetch(({ url }) => {
    if (url === '/api/chaos')
      return json(200, { control, trial: { status: 'completed', plan, runs: ids, id: 'trial' } })
    const id = url.split('/').at(-1)
    return json(200, { id, status: 'completed', steps: [{
      request_count: 60, skipped_count: 0, latency_ms: { p99: id === 'fault' ? 900 : 10 },
      errors: { count: 0, rate_percent: 0 }, successful_rps_in_step: 12,
    }] })
  })
  render(<MemoryRouter><ChaosPage desktop /></MemoryRouter>)
  expect(await screen.findByText('900 мс')).toBeTruthy()
  expect(screen.getAllByText(/Отчёт →/).map(a => a.getAttribute('href'))).toEqual(ids.map(id => '/runs/' + id))
  expect(screen.getByText(/После сброса: p99/)).toBeTruthy()
})

it('во время замеров блокирует вмешательство и останавливает именно текущий эксперимент', async () => {
  const calls = mockFetch(({ method }) => method === 'POST' ? new Response(null, { status: 202 })
    : json(200, { control, trial: { status: 'running', plan, runs: [], id: 'active' } }))
  render(<MemoryRouter><ChaosPage /></MemoryRouter>)
  const stop = await screen.findByText('Остановить и восстановить сеть')
  expect(screen.getByText('Отказы').hasAttribute('disabled')).toBe(true)
  await userEvent.click(stop)
  expect(calls.some(c => c.method === 'POST' && c.url === '/api/chaos/trials/active/stop')).toBe(true)
})
