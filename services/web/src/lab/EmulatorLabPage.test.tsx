// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { EmulatorConfiguration } from '../api/types'
import { json, mockFetch } from '../test/fetch'
import { EmulatorLabPage } from './EmulatorLabPage'

const initial: EmulatorConfiguration = {
  target_url: 'http://emulator:8080/work',
  capacity_rps: 0,
  settings: {
    mode: 'healthy', service_time: '250ms', workers: 3, queue_size: 32, slow_delay: '5s',
    jitter: '0s', outlier_rate: '0', outlier_delay: '0s', seed: '1',
  },
}

afterEach(() => vi.unstubAllGlobals())

it.each([false, true])('применяет режим и начинает пробный прогон (desktop=%s)', async (desktop) => {
  const calls = mockFetch((call) => {
    if (call.url === '/api/regression/config')
      return json(503, { detail: 'API поиска недоступен' })
    if (call.method === 'GET')
      return json(200, initial)
    if (call.method === 'PUT')
      return json(200, { ...initial, capacity_rps: 12, settings: { ...initial.settings, mode: 'saturation' } })
    if (call.method === 'POST')
      return json(201, { id: 'lab-run', status: 'created' })
    throw new Error('unexpected HTTP request')
  })
  render(
    <MemoryRouter initialEntries={['/lab']}>
      <Routes>
        <Route path="/lab" element={<EmulatorLabPage desktop={desktop} />} />
        <Route path="/runs/:id" element={<RunPath />} />
      </Routes>
    </MemoryRouter>,
  )
  const user = userEvent.setup()
  await user.click(await screen.findByRole('radio', { name: /Насыщение/ }))
  const launch = screen.getByRole('button', { name: 'Запустить пример' }) as HTMLButtonElement
  expect(launch.disabled).toBe(true)
  if (desktop) {
    expect(screen.getByText('Режим: Норма')).toBeTruthy()
    expect(screen.getByText('Есть неприменённые изменения')).toBeTruthy()
  }
  await user.click(screen.getByRole('button', { name: 'Применить настройки' }))
  expect(await screen.findByText('Настройки применены')).toBeTruthy()
  if (desktop) {
    expect(screen.getByText('Режим: Насыщение')).toBeTruthy()
    expect(screen.queryByText('Есть неприменённые изменения')).toBeNull()
  }
  expect(screen.getByText('6 · 9 · 12 · 15 · 18')).toBeTruthy()
  const update = calls.find((call) => call.method === 'PUT')
  expect(update).toMatchObject({ url: '/api/emulator/config', body: { mode: 'saturation', service_time: '250ms' } })
  await user.click(launch)
  expect(await screen.findByText('/runs/lab-run')).toBeTruthy()
  const run = calls.find((call) => call.method === 'POST')
  expect(run?.url).toBe('/api/runs')
  expect(run?.body).toMatchObject({
    target: { url: initial.target_url, method: 'GET' },
    steps: [6, 9, 12, 15, 18].map((target_rps) => ({ target_rps, duration_seconds: 10 })),
  })
})

function RunPath() {
  return <p>{useLocation().pathname}</p>
}
