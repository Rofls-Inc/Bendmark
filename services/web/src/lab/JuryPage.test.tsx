// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { json, mockFetch } from '../test/fetch'
import { JuryPage } from './JuryPage'

afterEach(() => vi.unstubAllGlobals())

it.each([false, true])('не подменяет прогноз ответом жюри (неопределённость: %s)', async uncertain => {
  const calls = mockFetch(({ method }) => {
    if (method === 'PUT') return json(200, { target_url: 'http://emulator:8080/work' })
    if (method === 'POST') return json(201, { id: 'demo' })
    return json(200, {
      id: 'demo', status: 'completed', emulator_configuration: { settings: { mode: 'slow' } },
      scenario: { steps: [{ target_rps: 15 }] },
      steps: [{ request_count: 45, latency_ms: { p99: 923 }, errors: { rate_percent: 0 }, skipped_count: 0 }],
      ml_diagnosis: { label: 'saturation', measurements: {
        peak_p99_ms: 923, peak_queue_length: 3, rejected_fraction: 0,
      } },
      analysis: { status: 'found', diagnosis: {
        status: 'diagnosed', cause: 'saturation', confidence: uncertain ? 'low' : 'high',
        explanation: 'Растёт очередь', evidence: [],
      } },
    })
  })
  render(<MemoryRouter initialEntries={['/lab/jury']}>
    <Routes><Route path="/lab/jury/:id?" element={<JuryPage desktop />} /></Routes>
  </MemoryRouter>)
  const user = userEvent.setup()
  await user.keyboard('4')
  expect(screen.queryByText('Замедление')).toBeNull()
  await user.click(screen.getByText('Запустить эксперимент'))
  expect(await screen.findByText(uncertain ? 'Недостаточно данных' : 'Гипотеза: Насыщение')).toBeTruthy()
  expect(calls.find(c => c.method === 'PUT')?.body).toMatchObject({ mode: 'slow' })
  expect(calls.find(c => c.method === 'POST')?.body).toEqual({
    name: 'Секретный эксперимент', target: { url: 'http://emulator:8080/work', method: 'GET' },
    steps: [6, 9, 15, 20].map(target_rps => ({ target_rps, duration_seconds: 3 })),
  })
  expect(screen.queryByText(/Выбор жюри:/)).toBeNull()
  await user.click(screen.getByText('Раскрыть выбор жюри'))
  expect(screen.getByText('Выбор жюри: Замедление')).toBeTruthy()
  expect(screen.getByText(uncertain ? 'Bendmark воздержался от ответа.' : 'Гипотеза не подтвердилась.')).toBeTruthy()
})
