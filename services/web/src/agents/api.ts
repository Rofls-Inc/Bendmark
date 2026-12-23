import { request, toError } from '../api/client'

export interface LiveAgent {
  running: boolean
  run_id: string
  step_index: number
  active_slots: number
  slot_limit: number
  completed: number
  skipped: number
  errors: number
  cpu_seconds: number | null
  rss_bytes: number | null
}
export interface PoolAgent {
  number: number
  address: string
  selected: boolean
  connection: 'online' | 'offline' | 'unsupported'
  live: LiveAgent | null
}
export interface CalibrationResult {
  agent_count: number
  run_id: string
  status: string
  successful_rps: number | null
  p99_ms: number | null
  skipped: number
  errors: number
  passed: boolean
}
export interface Calibration {
  status: 'running' | 'completed' | 'cancelled' | 'failed'
  rate: number
  candidates: number[]
  results: CalibrationResult[]
  testing: number | null
  run_id: string | null
  recommended: number | null
  message: string | null
}
export interface AgentPool {
  selected: number
  available: number
  calibration_enabled: boolean
  sampled_at: string
  agents: PoolAgent[]
  calibration: Calibration | null
}
async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await request(`/api/agents${path}`, init)
  if (!response.ok) throw await toError(response)
  return response.json()
}
export const getPool = (signal?: AbortSignal) => call<AgentPool>('', { signal })
export const selectPool = (count: number) => call<{ selected: number }>('/selection', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ count }),
})
export const startCalibration = (rate: number) => call<Calibration>('/calibration', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rate }),
})
export async function stopCalibration() {
  const response = await request('/api/agents/calibration/stop', { method: 'POST' })
  if (!response.ok) throw await toError(response)
}
