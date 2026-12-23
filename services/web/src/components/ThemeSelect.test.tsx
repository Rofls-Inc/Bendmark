// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { ThemeSelect } from './ThemeSelect'

function mockSystemTheme(dark: boolean) {
  const media = Object.assign(new EventTarget(), { matches: dark })
  vi.stubGlobal('matchMedia', vi.fn(() => media))

  return (nextDark: boolean) => act(() => {
    media.matches = nextDark
    media.dispatchEvent(new Event('change'))
  })
}

function expectTheme(mode: string, active: string) {
  const radio = screen.getByRole('radio', { checked: true }) as HTMLInputElement
  expect(radio.value).toBe(mode)
  expect(document.documentElement.dataset.theme).toBe(active)
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  delete document.documentElement.dataset.theme
  document.documentElement.removeAttribute('data-decorations')
})

it('по умолчанию следит за темой системы', () => {
  const changeSystemTheme = mockSystemTheme(false)
  render(<ThemeSelect />)
  expectTheme('system', 'light')
  expect(window.matchMedia).toHaveBeenCalledWith('(prefers-color-scheme: dark)')

  changeSystemTheme(true)
  expectTheme('system', 'dark')
})

it.each([
  ['light', true],
  ['dark', false],
  ['new-year', false],
] as const)('восстанавливает сохранённую тему %s', (saved, systemDark) => {
  localStorage.setItem('bendmark.theme', saved)
  mockSystemTheme(systemDark)
  render(<ThemeSelect />)
  expectTheme(saved, saved)
})

it('игнорирует неизвестное сохранённое значение', () => {
  localStorage.setItem('bendmark.theme', 'unknown')
  mockSystemTheme(true)
  render(<ThemeSelect />)
  expectTheme('system', 'dark')
})

it('сохраняет выбор и следит за системой только в системном режиме', async () => {
  const changeSystemTheme = mockSystemTheme(true)
  render(<ThemeSelect />)
  await userEvent.click(screen.getByRole('radio', { name: 'Светлая' }))
  expectTheme('light', 'light')
  expect(localStorage.getItem('bendmark.theme')).toBe('light')
  changeSystemTheme(false)
  changeSystemTheme(true)
  expectTheme('light', 'light')

  await userEvent.click(screen.getByRole('radio', { name: 'Тёмная' }))
  expectTheme('dark', 'dark')
  expect(localStorage.getItem('bendmark.theme')).toBe('dark')
  changeSystemTheme(false)
  expectTheme('dark', 'dark')

  await userEvent.click(screen.getByRole('radio', { name: 'Новогодняя' }))
  expectTheme('new-year', 'new-year')
  expect(localStorage.getItem('bendmark.theme')).toBe('new-year')
  changeSystemTheme(true)
  changeSystemTheme(false)
  expectTheme('new-year', 'new-year')

  await userEvent.click(screen.getByRole('radio', { name: 'Системная' }))
  expectTheme('system', 'light')
  expect(localStorage.getItem('bendmark.theme')).toBe('system')
  changeSystemTheme(true)
  expectTheme('system', 'dark')
})

it('следит за системой при недоступном хранилище', async () => {
  const changeSystemTheme = mockSystemTheme(true)
  vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
    throw new DOMException('Storage blocked', 'SecurityError')
  })
  render(<ThemeSelect />)
  expectTheme('system', 'dark')

  await userEvent.click(screen.getByRole('radio', { name: 'Светлая' }))
  expectTheme('system', 'dark')
  changeSystemTheme(false)
  expectTheme('system', 'light')
})

function decorationsSwitch() {
  return screen.getByRole('switch', { name: 'Новогодние украшения' }) as HTMLButtonElement
}

function expectDecorations(enabled: boolean) {
  expect(decorationsSwitch().getAttribute('aria-checked')).toBe(String(enabled))
  expect(document.documentElement.hasAttribute('data-decorations')).toBe(enabled)
}

it.each(['light', 'dark'])('переключает украшения независимо от темы %s и сохраняет выбор', async (theme) => {
  localStorage.setItem('bendmark.theme', theme)
  const { unmount } = render(<ThemeSelect />)
  expectDecorations(false)
  await userEvent.click(decorationsSwitch())
  expectDecorations(true)
  expectTheme(theme, theme)
  expect(localStorage.getItem('bendmark.theme')).toBe(theme)

  unmount()
  render(<ThemeSelect />)
  expectDecorations(true)
  await userEvent.click(decorationsSwitch())
  expectDecorations(false)
  expectTheme(theme, theme)
  expect(localStorage.getItem('bendmark.decorations')).toBe('false')
})

it.each([false, true])('новогодняя тема не меняет настройку базовых тем (%s)', async (enabled) => {
  localStorage.setItem('bendmark.theme', 'light')
  localStorage.setItem('bendmark.decorations', String(enabled))
  render(<ThemeSelect />)
  expectDecorations(enabled)
  await userEvent.click(screen.getByRole('radio', { name: 'Новогодняя' }))
  expectDecorations(true)
  expect(decorationsSwitch().disabled).toBe(true)
  expect(localStorage.getItem('bendmark.decorations')).toBe(String(enabled))

  await userEvent.click(screen.getByRole('radio', { name: 'Тёмная' }))
  expect(decorationsSwitch().disabled).toBe(false)
  expectDecorations(enabled)
})

it('сохраняет украшения при смене системной палитры', async () => {
  const changeSystemTheme = mockSystemTheme(false)
  render(<ThemeSelect />)
  await userEvent.click(decorationsSwitch())
  expectTheme('system', 'light')
  changeSystemTheme(true)
  expectTheme('system', 'dark')
  expectDecorations(true)
})

it('при заблокированном хранилище позволяет включить украшения до перезагрузки', async () => {
  mockSystemTheme(false)
  vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
    throw new DOMException('Storage blocked', 'SecurityError')
  })
  render(<ThemeSelect />)
  expectDecorations(false)
  await userEvent.click(decorationsSwitch())
  expectDecorations(true)
  expectTheme('system', 'light')
})
