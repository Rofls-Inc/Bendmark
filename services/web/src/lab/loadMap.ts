import type { EmulatorSettings, Run, Scenario } from '../api/types'
import { getRun, listRuns } from '../api/client'

export const workers = [4, 3, 2, 1]
export const rates = [3, 6, 9, 12, 15, 18]
export const seconds = 5
export const serviceMs = 250
export const queueSize = 12
export const thresholdMs = 500
export type Point = { workers: number; rate: number }
export const points = workers.flatMap(w => rates.map(rate => ({ workers: w, rate })))
export const pointName = (point: Point) => `Карта · пул ${point.workers} · ${point.rate} запр/с`

export function settings(point: Point): EmulatorSettings {
  return {
    mode: 'saturation', workers: point.workers, queue_size: queueSize,
    service_time: serviceMs + 'ms', slow_delay: '5s', jitter: '0s',
    outlier_rate: '0', outlier_delay: '0s', seed: '1',
  }
}

export function scenario(point: Point, url: string): Scenario {
  return {
    name: pointName(point), target: { method: 'GET', url },
    steps: [{ target_rps: point.rate, duration_seconds: seconds }],
  }
}

export const labels = {
  ok: 'Норма', overload: 'Выше порога', errors: 'Ошибки', skipped: 'Пропуски', unknown: 'Мало данных',
}

export function verdict(run: Run, point: Point) {
  const actual = run.emulator_configuration?.settings
  const plan = run.scenario.steps[0]
  const step = run.steps[0]
  if (!actual || Object.entries(settings(point)).some(([key, value]) => actual[key as keyof EmulatorSettings] !== value)
    || run.scenario.target.method !== 'GET' || !run.scenario.target.url.endsWith('/work')
    || run.scenario.steps.length !== 1 || plan.target_rps !== point.rate || plan.duration_seconds !== seconds)
    return 'unknown'
  if (step?.skipped_count > 0) return 'skipped'
  if (run.status !== 'completed' || run.steps.length !== 1 || step.target_rps !== point.rate
    || step.duration_seconds !== seconds || !step.request_count || !Number.isFinite(step.latency_ms.p99))
    return 'unknown'
  if (step.errors.count > 0) return 'errors'
  return step.latency_ms.p99 > thresholdMs ? 'overload' : 'ok'
}

// Список отсортирован от новых к старым. Загружаем отчёт только для последней попытки в каждой ячейке.
export async function history(signal: AbortSignal) {
  const wanted = new Set(points.map(pointName))
  const found = new Map<string, Run>()
  let before: string | undefined
  do {
    const page = await listRuns({ limit: 100, before }, signal)
    for (const summary of page.runs) {
      if (!wanted.delete(summary.scenario_name)) continue
      found.set(summary.scenario_name, await getRun(summary.id, signal))
    }
    before = page.next_before ?? undefined
  } while (before && wanted.size)
  return found
}
