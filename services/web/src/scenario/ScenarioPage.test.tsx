// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useParams } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Scenario } from '../api/types'
import { json, mockFetch } from '../test/fetch'
import { ScenarioPage } from './ScenarioPage'

function RunStub() {
  const { id } = useParams()
  return <p>страница прогона {id}</p>
}

function renderPage(state?: { scenario: Scenario }, desktop = false) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: '/', state }]}>
      <Routes>
        <Route path="/" element={<ScenarioPage desktop={desktop} />} />
        <Route path="/runs/:id" element={<RunStub />} />
      </Routes>
    </MemoryRouter>,
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ScenarioPage', () => {
  it('создаёт прогон и переходит на его страницу', async () => {
    const calls = mockFetch((call) => call.method === 'POST'
      ? json(201, { id: 'run-1', status: 'created' })
      : json(200, { runs: [], next_before: null }))
    renderPage()

    await userEvent.click(screen.getByRole('button', { name: 'Запустить' }))

    expect(await screen.findByText('страница прогона run-1')).toBeTruthy()
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/api/runs' })
    expect(calls[0].body).toMatchObject({ name: 'abstock-home-ramp', target: { method: 'GET' } })
    expect((calls[0].body as Scenario).steps).toHaveLength(7)
    // Новый прогон появится в «Недавних»: список перечитан с координатора
    expect(calls[1]).toMatchObject({ method: 'GET', url: '/api/runs?limit=10&excludeCalibration=true' })
    expect(calls).toHaveLength(2)
  })

  it('позволяет выбрать число агентов только для этого прогона', async () => {
    const calls = mockFetch(call => call.url === '/api/agents'
      ? json(200, { selected: 1, available: 8 })
      : call.method === 'POST' ? json(201, { id: 'run-2', status: 'created' })
      : json(200, { runs: [], next_before: null }))
    renderPage()
    await userEvent.click(screen.getByRole('button', { name: 'Выбрать количество вручную' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Все · 8' }))
    await userEvent.click(screen.getByRole('button', { name: 'Запустить' }))
    expect(await screen.findByText('страница прогона run-2')).toBeTruthy()
    expect(calls.find(c => c.method === 'POST')?.url).toBe('/api/runs?agentCount=8')
    expect(calls.some(c => c.method === 'PUT')).toBe(false)
  })

  it('ошибки 400 показывает у полей', async () => {
    mockFetch(() => json(400, {
      errors: {
        'target.url': ['Нужен абсолютный URL с http или https'],
        'steps[2].target_rps': ['Нагрузка должна расти: 150 после 200'],
      },
    }))
    renderPage()

    await userEvent.click(screen.getByRole('button', { name: 'Запустить' }))

    expect(await screen.findByText('Нужен абсолютный URL с http или https')).toBeTruthy()
    expect(screen.getByText('Ступень 3: Нагрузка должна расти: 150 после 200')).toBeTruthy()
    // Исправили поле - его ошибка ушла
    await userEvent.type(screen.getByDisplayValue('http://abstock:8080/'), 'x')
    expect(screen.queryByText('Нужен абсолютный URL с http или https')).toBeNull()
  })

  it('ошибка сети - общим сообщением', async () => {
    mockFetch(() => json(502, {}))
    renderPage()
    await userEvent.click(screen.getByRole('button', { name: 'Запустить' }))
    expect(await screen.findByText('Координатор ответил 502')).toBeTruthy()
  })

  it('неверное значение блокирует запуск без запроса', async () => {
    const calls = mockFetch(() => json(201, { id: 'x', status: 'created' }))
    renderPage()
    const step = screen.getByDisplayValue('50')
    await userEvent.clear(step)
    expect(screen.getByText('Нужно число больше нуля')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Запустить' }) as HTMLButtonElement).disabled).toBe(true)
    expect(calls).toHaveLength(0)
  })

  it('«Повторить» заполняет форму сценарием прогона', () => {
    renderPage({
      scenario: {
        name: 'checkout',
        target: { url: 'http://shop:8080/cart', method: 'GET' },
        steps: [10, 25, 40].map((target_rps) => ({ target_rps, duration_seconds: 5 })),
      },
    })
    expect(screen.getByDisplayValue('checkout')).toBeTruthy()
    expect(screen.getByDisplayValue('http://shop:8080/cart')).toBeTruthy()
    expect(screen.getByDisplayValue('10')).toBeTruthy()
    expect(screen.getByDisplayValue('40')).toBeTruthy()
    expect(screen.getByDisplayValue('15')).toBeTruthy()
    expect(screen.getByDisplayValue('5')).toBeTruthy()
    expect(screen.queryByText(/не укладываются/)).toBeNull()
  })

  it('предупреждение не блокирует запуск, ошибка блокирует', async () => {
    mockFetch(() => json(200, { runs: [], next_before: null }))
    renderPage()

    const url = screen.getByDisplayValue('http://abstock:8080/')
    await userEvent.clear(url)
    await userEvent.type(url, 'http://localhost:5062/')
    expect(screen.getByText(/localhost здесь — это сам агент/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Запустить' }) as HTMLButtonElement).disabled).toBe(false)

    await userEvent.clear(screen.getByDisplayValue('45'))
    expect((screen.getByRole('button', { name: 'Запустить' }) as HTMLButtonElement).disabled).toBe(true)
  })
  it.each([false, true])('POST с заголовками и телом уходит координатору (desktop=%s)', async (desktop) => {
    const calls = mockFetch((call) => call.method === 'POST'
      ? json(201, { id: 'run-2', status: 'created' })
      : json(200, { runs: [], next_before: null }))
    renderPage(undefined, desktop)

    const details = screen.queryByText('Заголовки запроса')?.closest('details')
    if (desktop)
      expect(details?.open).toBe(false)

    // У GET поля тела нет
    expect(screen.queryByPlaceholderText('{"quantity": 5}')).toBeNull()
    await userEvent.selectOptions(screen.getByDisplayValue('GET'), 'POST')
    await userEvent.click(screen.getByPlaceholderText('{"quantity": 5}'))
    await userEvent.paste('{"quantity": 5}')
    // Тело без Content-Type не запускается
    expect(screen.getByText(/нужен заголовок Content-Type/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Запустить' }) as HTMLButtonElement).disabled).toBe(true)
    if (desktop)
      expect(details?.open).toBe(true)

    await userEvent.click(screen.getByPlaceholderText('Content-Type: application/json'))
    await userEvent.paste('Content-Type: application/json\nX-Trace: abc')
    await userEvent.click(screen.getByRole('button', { name: 'Запустить' }))

    expect(await screen.findByText('страница прогона run-2')).toBeTruthy()
    expect((calls[0].body as Scenario).target).toEqual({
      url: 'http://abstock:8080/',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trace': 'abc' },
      body: '{"quantity": 5}',
    })
  })

  it.each([false, true])('«Повторить» переносит заголовки и тело (desktop=%s)', (desktop) => {
    renderPage({
      scenario: {
        name: 'orders',
        target: { url: 'http://shop:8080/orders', method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: 'qty=5' },
        steps: [{ target_rps: 10, duration_seconds: 5 }],
      },
    }, desktop)
    expect(screen.getByDisplayValue('PUT')).toBeTruthy()
    expect(screen.getByDisplayValue('Content-Type: text/plain')).toBeTruthy()
    expect(screen.getByDisplayValue('qty=5')).toBeTruthy()
    if (desktop)
      expect(screen.getByText('Заголовки запроса').closest('details')?.open).toBe(true)
  })
})

describe('Мои сценарии', () => {
  afterEach(() => {
    localStorage.removeItem('bendmark.scenarios.v1')
    vi.restoreAllMocks()
  })

  it('сохраняет без запуска, после повторного открытия запускает из списка с сохранёнными параметрами', async () => {
    const calls = mockFetch(({ method }) => method === 'POST'
      ? json(201, { id: 'saved-run', status: 'created' })
      : json(200, { runs: [], next_before: null }))
    const page = renderPage()
    const user = userEvent.setup()
    const name = screen.getByDisplayValue('abstock-home-ramp')
    await user.clear(name)
    await user.type(name, 'Заказы')
    await user.selectOptions(screen.getByDisplayValue('GET'), 'POST')
    await user.type(screen.getByPlaceholderText('Content-Type: application/json'), 'Content-Type: text/plain')
    await user.type(screen.getByPlaceholderText('{"quantity": 5}'), 'sample')
    await user.click(screen.getByText('Мои сценарии'))
    await user.click(screen.getByText('Сохранить сценарий'))
    expect(calls).toHaveLength(0)
    page.unmount()
    renderPage()
    await user.click(screen.getByText('Мои сценарии'))
    await user.click(screen.getByRole('button', { name: 'Запустить Заказы' }))
    expect(await screen.findByText('страница прогона saved-run')).toBeTruthy()
    expect(calls[0].body).toMatchObject({
      name: 'Заказы', target: { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'sample' },
    })
  })

  it('заменяет по имени, открывает для редактирования и удаляет из списка', async () => {
    renderPage()
    const user = userEvent.setup()
    await user.click(screen.getByText('Мои сценарии'))
    await user.click(screen.getByText('Сохранить сценарий'))
    await user.type(screen.getByDisplayValue('http://abstock:8080/'), 'test')
    await user.click(screen.getByText('Заменить сценарий'))
    await user.clear(screen.getByDisplayValue('http://abstock:8080/test'))
    await user.click(screen.getByText('Открыть'))
    expect(screen.getByDisplayValue('http://abstock:8080/test')).toBeTruthy()
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await user.click(screen.getByText('Мои сценарии'))
    await user.click(screen.getByText('Удалить'))
    expect(screen.queryByText('Открыть')).toBeNull()
  })

  it('сообщает об ошибке хранилища и оставляет обычный запуск доступным', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    renderPage()
    await userEvent.click(screen.getByText('Мои сценарии'))
    await userEvent.click(screen.getByText('Сохранить сценарий'))
    expect(screen.getByRole('alert').textContent).toContain('Не удалось записать')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Запустить' }).disabled).toBe(false)
  })
})
