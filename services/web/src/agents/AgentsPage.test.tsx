// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentsPage } from './AgentsPage'
import { json, mockFetch } from '../test/fetch'
import type { AgentPool } from './api'

const live = { running: true, run_id: 'run-1', step_index: 2, active_slots: 10, slot_limit: 100,
  completed: 42, skipped: 3, errors: 0, cpu_seconds: 1.5, rss_bytes: 10485760 }
const pool: AgentPool = { selected: 2, available: 3, sampled_at: '2026-12-21T17:00:00Z', calibration_enabled: true,
  agents: [{ number: 1, address: 'http://agent:50051', selected: true, connection: 'online', live },
    { number: 2, address: 'http://agent-2:50051', selected: true, connection: 'offline', live: null },
    { number: 3, address: 'http://agent-3:50051', selected: false, connection: 'unsupported', live: null }], calibration: null }

afterEach(() => vi.unstubAllGlobals())

it('показывает фактические метрики, недоступные агенты не имеют выдуманных данных', async () => {
  mockFetch(() => json(200, pool))
  render(<MemoryRouter><AgentsPage /></MemoryRouter>)
  expect(await screen.findByText('Agent 01')).toBeTruthy()
  expect(screen.getByText('Недоступен')).toBeTruthy()
  expect(screen.getByText('Нет телеметрии')).toBeTruthy()
  expect(screen.getByText('10 / 100')).toBeTruthy()
  expect(screen.getByRole('link', { name: /Текущий прогон/ }).getAttribute('href')).toBe('/runs/run-1')
})

it('применяет выбранное количество только после нажатия кнопки', async () => {
  let selected = pool.selected
  const calls = mockFetch(c => { if (c.method === 'PUT') { selected = 1; return json(200, { selected }) } return json(200, { ...pool, selected }) })
  render(<MemoryRouter><AgentsPage /></MemoryRouter>)
  const slider = await screen.findByRole('slider')
  fireEvent.change(slider, { target: { value: '1' } })
  expect(calls.every(c => c.method === 'GET')).toBe(true)
  await userEvent.click(screen.getByRole('button', { name: 'Применить' }))
  await waitFor(() => expect(calls.find(c => c.method === 'PUT')?.body).toEqual({ count: 1 }))
})

it('запускает только локальный профиль и отображает результат подбора', async () => {
  let started = false
  const calibration = { status: 'completed', rate: 120, candidates: [1, 2, 3], testing: null, run_id: null,
    recommended: 1, message: 'Найдена конфигурация', results: [{ agent_count: 1, run_id: 'cal-1', status: 'completed', successful_rps: 120, p99_ms: 10, skipped: 0, errors: 0, passed: true }] }
  const calls = mockFetch(c => { if (c.method === 'POST') { started = true; return json(202, calibration) } return json(200, { ...pool, calibration: started ? calibration : null }) })
  render(<MemoryRouter><AgentsPage /></MemoryRouter>)
  await userEvent.selectOptions(await screen.findByLabelText('Локальная нагрузка'), '120')
  await userEvent.click(screen.getByRole('button', { name: 'Запустить автоподбор' }))
  expect(await screen.findByText('Рекомендация: 1 аг.')).toBeTruthy()
  expect(calls.find(c => c.method === 'POST')?.body).toEqual({ rate: 120 })
  expect(screen.getByRole('link', { name: /1 аг./ }).getAttribute('href')).toBe('/runs/cal-1')
  expect(calls.some(c => c.method === 'PUT')).toBe(false)
  expect(screen.getByRole('button', { name: 'Применить рекомендацию' })).toBeTruthy()
})
