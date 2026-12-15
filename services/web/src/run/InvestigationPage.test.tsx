// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { json, mockFetch } from '../test/fetch'
import { InvestigationPage } from './InvestigationPage'

afterEach(() => vi.unstubAllGlobals())

it('показывает план до запуска и сохраняет измерения при ошибке GPT', async () => {
  const path = '/api/runs/source/investigation'
  let done = false
  const calls = mockFetch(({ method, url }) => {
    if (url === path + '/explanation') return json(503, { detail: 'Нет ключа' })
    if (url !== path) return json(200, { runs: [] })
    if (method === 'POST') done = true
    return json(done ? 202 : 200, {
      status: done ? 'completed' : 'ready', verdict: done ? 'Прокси' : 'План проверки', advice: '',
      probes: ['Исходная', 'Повтор', 'Снижение', 'Без прокси', 'Подтверждение'].map((title, i) => ({
        title, rate: i === 2 ? 6 : 12, run_id: 'run' + i,
        status: done ? 'completed' : null,
        step: done ? { latency_ms: { p99: i === 3 ? 3 : 700 }, errors: { rate_percent: 0 } } : null,
      })),
    })
  })
  render(<MemoryRouter initialEntries={['/runs/source/investigation']}>
    <Routes><Route path="/runs/:id/investigation" element={<InvestigationPage />} /></Routes>
  </MemoryRouter>)
  const user = userEvent.setup()
  await screen.findByText('Без прокси')
  expect(calls.every(call => call.method === 'GET')).toBe(true)
  await user.click(screen.getByText('Начать расследование'))
  await screen.findByText('Прокси')
  expect(calls.filter(call => call.method === 'POST')).toHaveLength(1)
  await user.click(screen.getByText('Объяснить результаты'))
  await screen.findByText('Нет ключа')
  expect(screen.getAllByText('700')).toHaveLength(4)
  expect(screen.getAllByRole('link', { name: /Готово/ })[3].getAttribute('href')).toBe('/runs/run3')
})
