// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { json, mockFetch } from '../test/fetch'
import { limitFoundRun } from '../test/limitFoundRun'
import { PhotoFinish } from './PhotoFinish'

afterEach(() => { vi.unstubAllGlobals() })

it('загружает по клику, разбирает самый долгий запрос и переключает интервал и ступень', async () => {
  const user = userEvent.setup()
  const calls = mockFetch(({ url }) => json(200, url.endsWith('/1/samples') ? [
    { agent: 1, scheduled_us: 0, started_us: 3000, finished_us: 13000, http_code: 200, timed_out: false },
    { agent: 2, scheduled_us: 1000000, started_us: 1002000, finished_us: 1402000, http_code: 0, timed_out: true },
  ] : []))
  const steps = limitFoundRun.steps.slice(0, 2).map(s => ({ ...s, latency_ms: { p50: 1, p90: 2, p99: 3 } }))
  render(<PhotoFinish runId="demo" steps={steps} />)
  expect(calls).toHaveLength(0)
  await user.click(screen.getByText('Разобрать запросы'))
  await screen.findByText('Таймаут')
  expect(calls[0].url).toBe('/api/runs/demo/steps/1/samples')
  screen.getByText('Ожидание у агента 2 мс')
  screen.getByText('HTTP с учётом сети 400 мс')
  await user.selectOptions(screen.getByLabelText('Интервал'), '0')
  screen.getByText('200')
  await user.selectOptions(screen.getByLabelText('Ступень'), '2')
  await screen.findByText(/Нет записанных запросов/)
})
