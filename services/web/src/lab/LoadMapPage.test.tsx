// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { json, mockFetch } from '../test/fetch'
import { LoadMapPage } from './LoadMapPage'

const config = {
  mode: 'saturation', workers: 3, queue_size: 12, service_time: '250ms', slow_delay: '5s',
  jitter: '0s', outlier_rate: '0', outlier_delay: '0s', seed: '1',
}
const plan = { target_rps: 15, duration_seconds: 5 }
const scenario = {
  name: 'Карта · пул 3 · 15 запр/с', target: { method: 'GET', url: 'http://emulator:8080/work' }, steps: [plan],
}
const run = {
  id: 'demo', status: 'completed', scenario, emulator_configuration: { settings: config },
  steps: [{ ...plan, request_count: 75, skipped_count: 0, errors: { count: 0 }, latency_ms: { p99: 1230 } }],
}

afterEach(() => vi.unstubAllGlobals())

it('выбор пустой точки не запускает нагрузку без подтверждения; отчёт открывается по ссылке', async () => {
  const calls = mockFetch(({ method, url }) => {
    if (method === 'PUT') return json(200, { target_url: scenario.target.url })
    if (method === 'POST') return json(201, { id: 'demo' })
    if (url.endsWith('/demo')) return json(200, run)
    return json(200, { runs: [], next_before: null })
  })
  render(<MemoryRouter><LoadMapPage desktop /></MemoryRouter>)
  const user = userEvent.setup()
  await screen.findByText(/Точек с отчётом/)
  await user.click(screen.getByRole('button', { name: scenario.name }))
  expect(calls.some(c => c.method !== 'GET')).toBe(false)
  await user.click(screen.getByText('Измерить точку'))
  const cell = await screen.findByRole('link', { name: /Выше порога · открыть отчёт/ })
  expect(cell.getAttribute('href')).toBe('/runs/demo')
  expect(calls.find(c => c.method === 'PUT')?.body).toEqual(config)
  expect(calls.find(c => c.method === 'POST')?.body).toEqual(scenario)
})

it.each(['Пропуски', 'Мало данных'])('восстанавливает последнюю попытку: %s', async label => {
  const calls = mockFetch(({ url }) => {
    if (url.endsWith('/demo')) return json(200, {
      ...run, steps: label === 'Пропуски' ? [{ ...run.steps[0], skipped_count: 2 }] : [],
    })
    return json(200, { runs: ['demo', 'old'].map(id => ({ id, scenario_name: scenario.name })), next_before: null })
  })
  render(<MemoryRouter><LoadMapPage /></MemoryRouter>)
  expect(await screen.findByText(label)).toBeTruthy()
  expect(calls.some(c => c.url.endsWith('/old'))).toBe(false)
})
