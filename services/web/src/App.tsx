import { Suspense, lazy, useState, useSyncExternalStore } from 'react'
import { Link, NavLink, Route, Routes, useLocation } from 'react-router'
import type { RunSummary } from './api/types'
import { HistoryPage } from './history/HistoryPage'
import { Logo } from './components/Logo'
import { InvestigationPage } from './run/InvestigationPage'
import { State } from './components/State'
import { ThemeSelect } from './components/ThemeSelect'
import { EmulatorLabPage } from './lab/EmulatorLabPage'
import { JuryPage } from './lab/JuryPage'
import { RegressionSearch } from './regressions/RegressionSearch'
import { refreshRecent, useRecentRuns } from './run/recent'
import { formatNumber } from './run/view'
import { ScenarioPage } from './scenario/ScenarioPage'
import { LoadMapPage } from './lab/LoadMapPage'
import { ChaosPage } from './chaos/ChaosPage'
import { AgentsPage } from './agents/AgentsPage'

// Графики тяжёлые, грузим их только на странице прогона
const RunPage = lazy(() => import('./run/RunPage').then((m) => ({ default: m.RunPage })))
const ComparePage = lazy(() => import('./compare/ComparePage').then((m) => ({ default: m.ComparePage })))

export function App() {
  const location = useLocation()
  const desktop = useSyncExternalStore(subscribeToDesktop, isDesktop)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)

  return (
    <div className={desktop ? 'layout desktop-layout' : 'layout'}
      data-sidebar-collapsed={desktop && sidebarCollapsed ? true : undefined}>
      <Sidebar desktop={desktop} collapsed={sidebarCollapsed}
        onToggle={() => setSidebarCollapsed((collapsed) => !collapsed)} />
      <main>
        <Routes>
          {/* key: каждый переход на форму начинает её заново, в том числе после «Повторить» */}
          <Route path="/" element={<ScenarioPage key={location.key} desktop={desktop} />} />
          <Route path="/agents" element={<AgentsPage desktop={desktop} />} />
          <Route path="/lab" element={<EmulatorLabPage desktop={desktop} />} />
          <Route path="/lab/jury/:id?" element={<JuryPage desktop={desktop} />} />
          <Route path="/regressions" element={<RegressionSearch desktop={desktop} />} />
          <Route path="/lab/map" element={<LoadMapPage desktop={desktop} />} />
          <Route path="/chaos" element={<ChaosPage desktop={desktop} />} />
          <Route path="/history" element={<HistoryPage desktop={desktop} />} />
          <Route path="/compare" element={
            <Suspense fallback={<div className="page"><State kind="loading" title="Загружаем…" /></div>}>
              <ComparePage desktop={desktop} />
            </Suspense>
          } />
          <Route path="/runs/:id/investigation" element={<InvestigationPage desktop={desktop} />} />
          <Route
            path="/runs/:id"
            element={
              <Suspense fallback={<div className="page"><State kind="loading" title="Загружаем…" /></div>}>
                <RunPage desktop={desktop} />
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

function isDesktop() {
  return window.matchMedia?.(desktopQuery)?.matches === true
}

function subscribeToDesktop(onChange: () => void) {
  const media = window.matchMedia?.(desktopQuery)
  media?.addEventListener('change', onChange)
  return () => media?.removeEventListener('change', onChange)
}

function Sidebar({ desktop, collapsed, onToggle }: {
  desktop: boolean
  collapsed: boolean
  onToggle: () => void
}) {
  const recent = useRecentRuns()
  const location = useLocation()
  // После перехода мобильное меню закрыто.
  const [openedAt, setOpenedAt] = useState<string | null>(null)
  const open = openedAt === location.key
  const toggleLabel = collapsed ? 'Развернуть меню' : 'Свернуть меню'

  return (
    <nav
      className={`sidebar${open ? ' open' : ''}`}
      aria-label="Навигация"
      onKeyDown={(e) => { if (e.key === 'Escape' && open) setOpenedAt(null) }}
    >
      <div className="sidebar-head">
        <Link to="/" className="brand"><span className="brand-mark"><Logo /></span>Bendmark</Link>
        {desktop && (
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
          <NavLink to="/" end className="new-run" aria-label="Новый прогон" title={desktop ? 'Новый прогон' : undefined}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            <span className="nav-label">Новый прогон</span>
          </NavLink>

          <NavLink to="/agents" aria-label="Агенты" title={desktop ? 'Агенты' : undefined}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="2" width="12" height="5" rx="1" stroke="currentColor"/><rect x="2" y="9" width="12" height="5" rx="1" stroke="currentColor"/><path d="M4 4.5h2M4 11.5h2" stroke="currentColor" strokeLinecap="round"/></svg>
            <span className="nav-label">Агенты</span>
          </NavLink>
          <NavLink to="/lab" aria-label="Лаборатория" title={desktop ? 'Лаборатория' : undefined}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M6 2h4M7 2v4l-3.7 5.7A1.5 1.5 0 0 0 4.6 14h6.8a1.5 1.5 0 0 0 1.3-2.3L9 6V2M5 10h6"
                stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="nav-label">Лаборатория</span>
          </NavLink>
          <NavLink to="/chaos" aria-label="Симуляция аварий" title={desktop ? 'Симуляция аварий' : undefined}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M1 8h3l2-6 4 12 2-6h3" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
            </svg>
            <span className="nav-label">Симуляция аварий</span>
          </NavLink>
          <NavLink to="/regressions" aria-label="Регрессии" title={desktop ? 'Регрессии' : undefined}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M2.5 12V4m0 8h11M4.5 9l2.8-3 2.4 1.8 3.2-4.1"
                stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="nav-label">Регрессии</span>
          </NavLink>
          <NavLink to="/history" aria-label="История прогонов" title={desktop ? 'История прогонов' : undefined}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M2 3v3h3M2 6a6 6 0 1 1 .3 4.8M8 5v3l2 1.5"
                stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="nav-label">История прогонов</span>
          </NavLink>
          <NavLink to="/compare" aria-label="Сравнение прогонов" title={desktop ? 'Сравнение прогонов' : undefined}>
            {desktop && (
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
              title={desktop ? run.scenario_name ?? run.id : run.id}>
              {desktop
                ? <svg className={`recent-icon status-${run.status}`} width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M1.5 8h3l1.8-4.5 3.2 9L11.3 8h3.2" stroke="currentColor"
                      strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                : <span className={`dot status-${run.status}`} aria-hidden />}
              <span className="recent-name">{run.scenario_name}</span>
              <span className={`recent-meta status-${run.status}`} aria-hidden>{recentMeta(run)}</span>
            </NavLink>
          ))}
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
