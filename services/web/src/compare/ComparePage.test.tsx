// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { Run } from '../api/types'
import { demoRun } from '../demo/demoRun'
import { json, mockFetch } from '../test/fetch'
import { ComparePage } from './ComparePage'
import { pairSteps } from './compareSteps'

afterEach(() => vi.unstubAllGlobals())

it('показывает настройки сохранённых прогонов и разницу на общей ступени', async () => {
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

  render(<MemoryRouter initialEntries={['/compare?before=before']}><ComparePage /></MemoryRouter>)
  const afterSelect = screen.getByRole('combobox', { name: 'После' })
  await within(afterSelect).findByRole('option', { name: /После настройки/ })
  await userEvent.selectOptions(afterSelect, 'after')

  const metrics = within(await screen.findByRole('region', { name: 'Разница на одной ступени' }))
  expect(metrics.getByText('12 → 18')).toBeTruthy()
  expect(metrics.getByText('-25 п. п.')).toBeTruthy()
  const table = within(screen.getByRole('region', { name: 'Ступени · до → после' }))
  expect(table.getByText('25 → 0')).toBeTruthy()
  expect(screen.getAllByText('Обработчики')).toHaveLength(2)
  expect(calls.map((call) => call.url)).toContain('/api/runs/before')
  expect(calls.map((call) => call.url)).toContain('/api/runs/after')
})

it('сопоставляет ступени по нагрузке и длительности и исключает пропуски', () => {
  const step = demoRun.steps[0]
  const longer = { ...step, duration_seconds: step.duration_seconds + 1 }
  const skipped = { ...step, skipped_count: 2 }
  expect(pairSteps([step], [longer])).toEqual([])
  expect(pairSteps([step], [skipped])).toEqual([{ before: step, after: skipped, valid: false }])
})

function example(id: string, workers: number, p99: number, errorRate: number, successfulRps: number): Run {
  return {
    ...demoRun,
    id,
    status: 'completed',
    scenario: { ...demoRun.scenario, name: id === 'before' ? 'До настройки' : 'После настройки' },
    emulator_configuration: {
      capacity_rps: workers * 4,
      settings: {
        mode: 'saturation', workers, service_time: '250ms', queue_size: 1, slow_delay: '5s',
        jitter: '0s', outlier_rate: '0', outlier_delay: '0s', seed: '1',
      },
    },
    steps: [{
      ...demoRun.steps[0],
      target_rps: 18,
      throughput_rps: 18.3,
      latency_ms: { p50: 250, p90: p99, p99 },
      errors: { count: 15, rate_percent: errorRate },
      successful_rps_in_step: successfulRps,
    }],
  }
}
