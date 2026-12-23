import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { App } from './App'
import './styles.css'
import './desktop-report.css'
import './desktop-scenario.css'
import './desktop-live.css'
import './desktop-compare.css'
import './desktop-lab.css'
import './new-year.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
