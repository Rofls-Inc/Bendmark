// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { RunStatus } from '../api/types'
import { json, mockFetch } from '../test/fetch'
import { HistoryPage } from './HistoryPage'

afterEach(() => vi.unstubAllGlobals())

function run(id: string, scenario_name = 'shop', status: RunStatus = 'completed') {
  return { id, scenario_name, status, created_at: '2026-10-10T12:00:00Z' }
}

function Destination() {
  const { pathname, search } = useLocation()
  return <p>{pathname}{search}</p>
}

function renderPage(path = '/history') {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/history" element={<HistoryPage />} />
        <Route path="*" element={<Destination />} />
      </Routes>
    </MemoryRouter>,
  )
}

it('находит сценарий с дальних страниц, показывает дату и статус, открывает прогон', async () => {
  const calls = mockFetch(({ url }) => url.includes('before=new')
    ? json(200, { runs: [run('old', 'Касса & склад', 'aborted')], next_before: null })
    : json(200, { runs: [run('new')], next_before: 'new' }))
  renderPage()
  await screen.findByRole('option', { name: 'Касса & склад' })
  expect(calls.map((call) => call.url)).toEqual(['/api/runs?limit=100', '/api/runs?limit=100&before=new'])
  await userEvent.selectOptions(screen.getByRole('combobox'), 'Касса & склад')
  const link = screen.getByRole('link')
  expect(link.querySelector('time')?.dateTime).toBe('2026-10-10T12:00:00Z')
  expect(within(link).getByText('остановлен')).toBeTruthy()
  await userEvent.click(link)
  expect(screen.getByText('/runs/old')).toBeTruthy()
})

it('сравнивает только два завершённых прогона, более ранний становится «До»', async () => {
  mockFetch(() => json(200, { runs: [
    run('new'), run('active', 'shop', 'running'), run('failed', 'shop', 'failed'),
    run('stopped', 'shop', 'aborted'), run('queue', 'shop', 'created'), run('old'), run('third'),
  ], next_before: null }))
  renderPage()
  const boxes = await screen.findAllByRole<HTMLInputElement>('checkbox')
  const compare = screen.getByRole<HTMLButtonElement>('button', { name: 'Сравнить' })
  expect(compare.disabled).toBe(true)
  expect(boxes.slice(1, 5).every((box) => box.disabled)).toBe(true)
  await userEvent.click(boxes[0])
  expect(compare.disabled).toBe(true)
  await userEvent.click(boxes[6])
  expect(boxes[5].disabled).toBe(true)
  await userEvent.click(boxes[6])
  await userEvent.click(boxes[5])
  await userEvent.click(compare)
  expect(screen.getByText('/compare?before=old&after=new')).toBeTruthy()
})

it('сбрасывает выбор при смене фильтра и поддерживает ссылку на сценарий без запусков', async () => {
  mockFetch(() => json(200, { runs: [run('a'), run('b', 'cart')], next_before: null }))
  renderPage('/history?scenario=other')
  expect(await screen.findByText('У этого сценария пока нет прогонов')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Все сценарии' }))
  await userEvent.click(screen.getAllByRole('checkbox')[0])
  await userEvent.selectOptions(screen.getByRole('combobox'), 'cart')
  expect(screen.getByText('Выбрано 0 из 2')).toBeTruthy()
  expect(screen.getByRole('link').getAttribute('href')).toBe('/runs/b')
})

it('после ошибки загрузки позволяет повторить запрос и различает пустой ответ', async () => {
  let online = false
  mockFetch(() => online ? json(200, { runs: [], next_before: null }) : json(503, {}))
  renderPage()
  expect(await screen.findByText('Не удалось загрузить историю')).toBeTruthy()
  online = true
  await userEvent.click(screen.getByRole('button', { name: 'Повторить загрузку' }))
  expect(await screen.findByText('История прогонов пока пуста')).toBeTruthy()
  expect(screen.getByRole('link').getAttribute('href')).toBe('/')
})

it('при сбое на следующей странице сохраняет строки и повторяет только неудачный запрос', async () => {
  let online = false
  const calls = mockFetch(({ url }) => {
    if (!url.includes('before=')) return json(200, { runs: [run('first')], next_before: 'first' })
    return online ? json(200, { runs: [run('second')], next_before: null }) : json(502, {})
  })
  renderPage()
  await screen.findByRole('alert')
  await userEvent.click(screen.getByRole('checkbox'))
  online = true
  await userEvent.click(screen.getByRole('button', { name: 'Повторить загрузку' }))
  await screen.findByText('second')
  expect(screen.getAllByRole('link')).toHaveLength(2)
  expect(screen.getByText('Выбрано 1 из 2')).toBeTruthy()
  expect(calls[2].url).toBe('/api/runs?limit=100&before=first')
})
