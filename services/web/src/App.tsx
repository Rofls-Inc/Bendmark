import { Suspense, lazy, useState, useSyncExternalStore } from 'react'
import { Link, NavLink, Route, Routes, useLocation } from 'react-router'
import type { RunSummary } from './api/types'
import { Logo } from './components/Logo'
import { State } from './components/State'
import { ThemeSelect } from './components/ThemeSelect'
import { DEMO_RUN_ID } from './demo/demoRun'
import { EmulatorLabPage } from './lab/EmulatorLabPage'
import { refreshRecent, useRecentRuns } from './run/recent'
import { formatNumber } from './run/view'
import { ScenarioPage } from './scenario/ScenarioPage'

// Графики тяжёлые, грузим их только на странице прогона
const RunPage = lazy(() => import('./run/RunPage').then((m) => ({ default: m.RunPage })))
const ComparePage = lazy(() => import('./compare/ComparePage').then((m) => ({ default: m.ComparePage })))

const demos = [
  { id: DEMO_RUN_ID, label: 'Предел найден' },
  { id: 'demo-live', label: 'Идёт прогон' },
  { id: 'demo-aborted', label: 'Остановлен' },
  { id: 'demo-failed', label: 'Сбой' },
  { id: 'demo-skipped', label: 'С пропусками' },
]

export function App() {
  const location = useLocation()
  const desktopDark = useSyncExternalStore(subscribeToDesktopDark, isDesktopDark)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)

  return (
    <div className={desktopDark ? 'layout desktop-dark' : 'layout'}
      data-sidebar-collapsed={desktopDark && sidebarCollapsed ? true : undefined}>
      <Sidebar desktopDark={desktopDark} collapsed={sidebarCollapsed}
        onToggle={() => setSidebarCollapsed((collapsed) => !collapsed)} />
      <main>
        <Routes>
          {/* key: каждый переход на форму начинает её заново, в том числе после «Повторить» */}
          <Route path="/" element={<ScenarioPage key={location.key} />} />
          <Route path="/lab" element={<EmulatorLabPage />} />
          <Route path="/compare" element={
            <Suspense fallback={<div className="page"><State kind="loading" title="Загружаем…" /></div>}>
              <ComparePage />
            </Suspense>
          } />
          <Route
            path="/runs/:id"
            element={
              <Suspense fallback={<div className="page"><State kind="loading" title="Загружаем…" /></div>}>
                <RunPage desktopDark={desktopDark} />
              </Suspense>
            }
          />
          <Route
            path="*"
            element={
              <div className="page">
                <State kind="empty" title="Страница не найдена">
                  <Link to="/">К новому прогону</Link>
                </State>
              </div>
            }
          />
        </Routes>
      </main>
    </div>
  )
}

const desktopQuery = '(min-width: 1101px)'

function isDesktopDark() {
  return document.documentElement.dataset.theme === 'dark' && window.matchMedia?.(desktopQuery)?.matches === true
}

function subscribeToDesktopDark(onChange: () => void) {
  const media = window.matchMedia?.(desktopQuery)
  const observer = new MutationObserver(onChange)
  observer.observe(document.documentElement, { attributeFilter: ['data-theme'] })
  media?.addEventListener('change', onChange)
  return () => {
    observer.disconnect()
    media?.removeEventListener('change', onChange)
  }
}

function Sidebar({ desktopDark, collapsed, onToggle }: {
  desktopDark: boolean
  collapsed: boolean
  onToggle: () => void
}) {
  const recent = useRecentRuns()
  const location = useLocation()
  // Меню на узком экране; на широком список виден всегда.
  // Помним, на какой странице его открыли: после перехода оно закрыто
  const [openedAt, setOpenedAt] = useState<string | null>(null)
  const open = openedAt === location.key
  const [demosOpen, setDemosOpen] = useState<boolean | null>(null)
  const showDemos = !desktopDark || (demosOpen ?? demos.some(({ id }) => location.pathname === `/runs/${id}`))
  const toggleLabel = collapsed ? 'Развернуть меню' : 'Свернуть меню'

  return (
    <nav
      className={`sidebar${open ? ' open' : ''}`}
      aria-label="Навигация"
      onKeyDown={(e) => { if (e.key === 'Escape' && open) setOpenedAt(null) }}
    >
      <div className="sidebar-head">
        <Link to="/" className="brand"><span className="brand-mark"><Logo /></span>Bendmark</Link>
        {desktopDark && (
          <button type="button" className="desktop-menu-toggle" aria-label={toggleLabel} title={toggleLabel}
            aria-expanded={!collapsed} aria-controls="sidebar-nav" onClick={onToggle}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect x="2" y="3" width="12" height="10" rx="1.5" stroke="currentColor" />
              <path d="M6 3v10" stroke="currentColor" />
            </svg>
          </button>
        )}
        <button
          type="button"
          className="menu-toggle"
          aria-expanded={open}
          aria-controls="sidebar-nav"
          onClick={() => setOpenedAt(open ? null : location.key)}
        >
          {open ? 'Закрыть' : 'Меню'}
        </button>
      </div>

      <div className="sidebar-nav" id="sidebar-nav">
        <div className="sidebar-links">
          <NavLink to="/" end className="new-run" aria-label="Новый прогон" title={desktopDark ? 'Новый прогон' : undefined}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            <span className="nav-label">Новый прогон</span>
          </NavLink>

          <NavLink to="/lab" aria-label="Лаборатория" title={desktopDark ? 'Лаборатория' : undefined}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M6 2h4M7 2v4l-3.7 5.7A1.5 1.5 0 0 0 4.6 14h6.8a1.5 1.5 0 0 0 1.3-2.3L9 6V2M5 10h6"
                stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="nav-label">Лаборатория</span>
          </NavLink>
          <NavLink to="/compare" aria-label="Сравнение прогонов" title={desktopDark ? 'Сравнение прогонов' : undefined}>
            {desktopDark && (
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M3 5h10m0 0-3-3m3 3-3 3M13 11H3m0 0 3-3m-3 3 3 3"
                  stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            )}
            <span className="nav-label">Сравнение прогонов</span>
          </NavLink>

          <span className="nav-group">Недавние</span>
          {recent.kind === 'loading' && <span className="nav-note">Загружаем…</span>}
          {recent.kind === 'error' && (
            <span className="nav-note error">
              <span className="nav-label">{recent.message}{' '}</span>
              <button type="button" className="link recent-retry" aria-label="Повторить" title={recent.message}
                onClick={() => refreshRecent()}><span className="nav-label">Повторить</span></button>
            </span>
          )}
          {recent.kind === 'ready' && recent.runs.length === 0 && <span className="nav-note">Прогонов пока нет</span>}
          {recent.kind === 'ready' && recent.runs.map((run) => (
            <NavLink key={run.id} to={`/runs/${run.id}`} aria-label={run.scenario_name ?? run.id}
              title={desktopDark ? run.scenario_name ?? run.id : run.id}>
              <span className={`dot status-${run.status}`} aria-hidden />
              <span className="recent-name">{run.scenario_name}</span>
              <span className={`recent-meta status-${run.status}`} aria-hidden>{recentMeta(run)}</span>
            </NavLink>
          ))}

          {desktopDark ? (
            <button type="button" className="demo-toggle" aria-label="Демо" aria-expanded={showDemos}
              aria-controls="sidebar-demos" title="Демо" onClick={() => setDemosOpen(!showDemos)}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="m6 4 5 4-5 4z" stroke="currentColor" strokeLinejoin="round" />
              </svg>
              <span className="nav-label">Демо</span>
            </button>
          ) : <span className="nav-group">Демо</span>}
          <div className="sidebar-demos" id="sidebar-demos" hidden={!showDemos}>
            {demos.map((demo) => (
              <NavLink key={demo.id} to={`/runs/${demo.id}`} aria-label={demo.label}
                title={desktopDark ? demo.label : undefined}>
                {desktopDark && <span className="dot demo-dot" aria-hidden />}
                <span className="recent-name">{demo.label}</span>
              </NavLink>
            ))}
          </div>
        </div>

        <ThemeSelect />
      </div>
    </nav>
  )
}

// Короткая подпись справа: предел, если он есть, иначе состояние
function recentMeta(run: RunSummary): string {
  switch (run.status) {
    case 'created':
      return 'очередь'
    case 'running':
      return 'идёт'
    case 'failed':
      return 'сбой'
    case 'aborted':
      return 'стоп'
    case 'completed':
      if (run.limit_rps === null)
        return ''
      return run.analysis_status === 'not_found' ? `≥${formatNumber(run.limit_rps)}` : formatNumber(run.limit_rps)
  }
}
