// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { Run } from '../api/types'
import { limitFoundRun } from '../test/limitFoundRun'
import { json, mockFetch } from '../test/fetch'
import { ComparePage } from './ComparePage'
import { pairSteps } from './compareSteps'

afterEach(() => vi.unstubAllGlobals())

it.each([false, true])('показывает настройки и разницу на общей ступени (desktop=%s)', async (desktop) => {
  const before = example('before', 3, 1100, 25, 12)
  const after = example('after', 6, 250, 0, 18)
  const calls = mockFetch(({ url }) => {
    if (url.startsWith('/api/runs?')) {
      return json(200, {
        runs: [before, after].map((run) => ({
          id: run.id, scenario_name: run.scenario.name, status: run.status, created_at: run.created_at,
        })),
        next_before: null,
      })
    }
    return json(200, url.endsWith('/before') ? before : after)
  })

  render(<MemoryRouter initialEntries={['/compare?before=before']}><ComparePage desktop={desktop} /></MemoryRouter>)
  const afterSelect = screen.getByRole('combobox', { name: 'После' })
  await within(afterSelect).findByRole('option', { name: /После настройки/ })
  await userEvent.selectOptions(afterSelect, 'after')

  const metrics = within(await screen.findByRole('region', { name: 'Разница на одной ступени' }))
  expect(metrics.getByText('12 → 18')).toBeTruthy()
  expect(metrics.getByText('-25 п. п.')).toBeTruthy()
  const table = within(screen.getByRole('region', { name: desktop ? 'Общие ступени' : 'Ступени · до → после' }))
  expect(table.getByText('25 → 0')).toBeTruthy()
  if (desktop) {
    expect(screen.getByRole('link', { name: 'Открыть отчёт «До»' }).getAttribute('href')).toBe('/runs/before')
    expect(screen.getByRole('link', { name: 'Открыть отчёт «После»' }).getAttribute('href')).toBe('/runs/after')
    const summary = screen.getByText('Параметры обоих прогонов')
    expect(summary.closest('details')?.open).toBe(false)
    await userEvent.click(summary)
    expect(summary.closest('details')?.open).toBe(true)
  }
  expect(screen.getAllByText('Обработчики')).toHaveLength(2)
  expect(calls.map((call) => call.url)).toContain('/api/runs/before')
  expect(calls.map((call) => call.url)).toContain('/api/runs/after')
})

it('сопоставляет ступени по нагрузке и длительности и исключает пропуски', () => {
  const step = limitFoundRun.steps[0]
  const longer = { ...step, duration_seconds: step.duration_seconds + 1 }
  const skipped = { ...step, skipped_count: 2 }
  expect(pairSteps([step], [longer])).toEqual([])
  expect(pairSteps([step], [skipped])).toEqual([{ before: step, after: skipped, valid: false }])
})

function example(id: string, workers: number, p99: number, errorRate: number, successfulRps: number): Run {
  return {
    ...limitFoundRun,
    id,
    status: 'completed',
    scenario: { ...limitFoundRun.scenario, name: id === 'before' ? 'До настройки' : 'После настройки' },
    emulator_configuration: {
      capacity_rps: workers * 4,
      settings: {
        mode: 'saturation', workers, service_time: '250ms', queue_size: 1, slow_delay: '5s',
        jitter: '0s', outlier_rate: '0', outlier_delay: '0s', seed: '1',
      },
    },
    steps: [{
      ...limitFoundRun.steps[0],
      target_rps: 18,
      throughput_rps: 18.3,
      latency_ms: { p50: 250, p90: p99, p99 },
      errors: { count: 15, rate_percent: errorRate },
      successful_rps_in_step: successfulRps,
    }],
  }
}

it('различает по дате старые прогоны одного сценария за пределами первой страницы', async () => {
  mockFetch(({ url }) => {
    if (url.startsWith('/api/runs?')) return json(200, { runs: [], next_before: null })
    return json(200, {
      ...limitFoundRun, id: url.split('/').at(-1),
      created_at: url.endsWith('/old') ? '2025-01-02T12:00:00Z' : '2026-01-02T12:00:00Z',
    })
  })
  render(<MemoryRouter initialEntries={['/compare?before=old&after=new']}><ComparePage /></MemoryRouter>)
  const before = screen.getByRole('combobox', { name: 'До' })
  const after = screen.getByRole('combobox', { name: 'После' })
  expect(await within(before).findByRole('option', { name: /2025/ })).toBeTruthy()
  expect(within(after).getByRole('option', { name: /2026/ })).toBeTruthy()
})
